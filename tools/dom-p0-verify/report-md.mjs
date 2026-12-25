// Chinese Markdown report generator for DOM P0 differential verification.

const CATEGORY_LABELS = {
  dataset: 'dataset 与 data-* 属性同步',
  classlist: 'classList / class token 语义',
  attributes: 'setAttribute / removeAttribute 守卫',
  innerhtml: 'innerHTML 解析 / 实体 / 序列化',
  coalesce: '同帧多次写入 coalesce 与屏障',
  events: 'W3C 事件捕获/冒泡/once/stop/passive',
  activation: 'checkbox / label / button 默认激活',
  geometry: '受控样式 getBoundingClientRect',
};

const SUGGESTED_FIX_LOCATIONS = [
  {
    match: (m) => m.category === 'events' && m.armMode === 'pure-js-bridge-core',
    where: 'audit/src/dom-bridge/events.mjs',
    hints: [
      ['at-target-order', 'dispatchEventW3C 的 invokeOnNode 在 AT_TARGET 阶段当前只按注册序过滤执行（:638-642）；Chromium 140 实测在 target 处先执行全部 capture 监听（按注册序）再执行全部 bubble 监听（按注册序）。建议在 AT_TARGET 分两轮过滤（先 wantCapture=true 再 false），或按 Chrome 对拍更新设计口径。'],
      ['listener-added-ancestor-snapshot', 'dispatchEventW3C 在 :616-621 一次性快照全部节点监听列表，导致目标派发期间祖先新注册的监听器本次不触发；Chrome 按「每个节点开始处理时快照该节点监听列表」执行（祖先尚未开始处理，其新监听器本次可触发，但同节点新加的不触发）。建议改为逐节点到达时快照 + addedSeq 检查仅限当前节点快照之后新增的项。'],
      ['AT_TARGET', '检查 dispatchEventW3C 的 AT_TARGET 循环（:679-683）与 :639-642 相位过滤。'],
      ['eventPhase', '检查 events.mjs :666-695 捕获/目标/冒泡阶段 eventPhase 与 currentTarget 设置。'],
      ['passive', '检查 events.mjs preventDefaultFn（:586-594）passiveDepth 递减与派发循环。'],
      ['stopPropagation', '检查 events.mjs state.propagationStopped / immediateStopped（:572-585, :628-695）与 cancelBubble 同步。'],
      ['bubbles', '检查 dispatchEventW3C 对 `evt.bubbles !== false` 的默认处理（:540）以及 DOM 规范默认 bubbles=false 的差异。'],
    ],
  },
  {
    match: (m) => m.category === 'dataset',
    where: 'audit/src/dom-bridge/value-guards.mjs',
    hints: [
      ['dataset', '检查 createDataset 的 toAttrKey（:1262-1266）与 Proxy get/set/has/ownKeys 陷阱（:1271-1315）：非法属性名（含连字符 foo-bar、前缀 data-foo）在 Chrome 中应抛 SyntaxError；`' + "'" + 'data-foo' + "'" + ' in dataset` 应为 false。'],
      ['same-value', '检查 setAttributeGuarded 同值短路（:875-883）与 docs/08 A3.1 的 Oracle 口径：Chrome 同值 setAttribute 仍发 MutationObserver 属性记录，但 audit 的短路设计有意跳过该 MO 记录（docs/05 §6.3.2 已记录此取舍）。'],
    ],
  },
  {
    match: (m) => m.category === 'classlist',
    where: 'audit/src/dom-bridge/value-guards.mjs',
    hints: [
      ['replace', 'createGuardedClassList.replace（:1385-1398）在 `cur.has(b) && a !== b` 分支先 `cur.delete(a)` 再 `guard(...)`，此时 guard 内 `prevSet` 读取的是已被删除 a 的 `_classes`（引用同一 Set 时甚至引用不同步），且 Chrome replace 在目标 token 已存在时会把 oldName 移除并将 newName 保留在原位置语义合并（Chrome 实测 `b a`.replace(a,b) => `b`，`c a b`.replace(a,b) => `c b`）。建议直接基于目标 token 序列一次性计算去重后的有序结果再 applyClassChange。'],
      ['class', 'createGuardedClassList 的 add/remove/toggle（:1362-1384）静默 trim/忽略含空格 token，而 Chrome DOMTokenList 对空串抛 SyntaxError、含 HTML 空白抛 InvalidCharacterError。注意：在桥接 UINode 宿主上 class 属性由 `_classes` 规范化序列化，Chrome 原生 `setAttribute("class", " b  a ")` 则保留原始字符串到 getAttribute/className/outerHTML。'],
      ['parseClassTokens', '检查 parseClassTokens（:185-190）的 `\\s+` 切分（JS \\s 含 \\u00a0 等非 ASCII 空白，而 HTML space 仅含 TAB/LF/FF/CR/space 五种字符！DOMTokenList 与 HTML 解析器均只按 HTML space 分割，非断行空格 \\u00a0 是合法类名一部分）。'],
    ],
  },
  {
    match: (m) => m.category === 'attributes',
    where: 'audit/src/dom-bridge/value-guards.mjs',
    hints: [
      ['same-value', 'setAttributeGuarded 对同值写直接 unchangedResult("same-value")（:881-882），不会触发 W3C MutationObserver 的 attributes 记录（Chrome 每次 setAttribute 都会入队一条 oldValue 记录，无论值是否相同）。docs/05 §6.3.2 明确将此列为「不破坏布局/级联的性能短路取舍」，但与「与 Chrome 同输入 P0 行为 100% 含 MO 回调批次计数」口径不一致——若 M2 门要求 MO 严格一致，需在桥独立轻量 MO 缓冲中补记同值属性记录。'],
      ['disabled', 'value-guards.mjs :720-725 对布尔属性 `disabled` 强制写 `attrs.disabled = "disabled"`，而 Chrome `setAttribute("disabled", "false")` 保留原字符串 `"false"` 在 getAttribute 与 outerHTML 中（布尔语义只看存在性）。建议对 disabled 存储原始 strValue（如 UINode disabled getter 需要非空字符串兼容，请核 UINode `!!attrs.disabled` 对 `""` 的特判）并单独核对。'],
      ['src', '检查 setSrcGuarded / setSrcGuardedInternal（:1150-1226）与 IMG src 写入路径。'],
      ['attrKeyFor', '检查 attrKeyFor / normalizeAttrName（:133-151）与 applyAttributeValue / applyRemoveAttrValue 属性名大小写处理。'],
    ],
  },
  {
    match: (m) => m.category === 'innerhtml',
    where: 'audit/src/dom-bridge/innerhtml-bridge.mjs / value-guards.mjs / src/reconcile/skeleton.mjs',
    hints: [
      ['实体', '纯 JS 片段解析回退路径使用 tokenizeHtml + decodeHtmlEntities：ENTITY_RE（skeleton.mjs:207）要求实体必须以 `;` 结尾（Chrome HTML5 允许部分无分号命名实体如 `&amp `，且数值字符引用可无分号 `&#65`），codePointText（:212）对 C1 控制码（0x80–0x9F，如 `&#128;` 应为 € U+20AC）未做 Windows-1252 映射。建议扩展 decodeHtmlEntities 覆盖 HTML5 常见无分号实体与数字引用 C1 映射表。'],
      ['table', '纯 JS 片段解析回退对 `<table><tr><td>` 未完整实现 HTML5 foster parenting / `<tbody>` 自动插入的所有上下文（innerhtml-bridge 对含 `<table>` 模板返回 `ineligible-template:table-markup` 走 fallback，回退解析在复杂表格边界与 Chrome HTML5 tree builder 可能有差异）。建议核对宿主 L3 fallback 是否直接走完整 HTML5 解析器，或在纯 JS parser 补齐 table 插入模式。'],
      ['p ', 'HTML5 闭合标签恢复规则（如 `<p>a<div>b</div></p>` 末尾生成空 `<p></p>`）在纯 JS 简化片段解析器中按栈匹配处理，与完整 HTML5 tree builder 的「格式元素重建 / active formatting elements」规则存在边界差异。'],
      ['script', 'innerHTML 写入含 `<script>` 或 `<style>` 或 `<canvas>` 时 parseTemplate 标记 `fastEligible:false`（skeleton.mjs ineligibleReasonOfFlags:1051-1063），makeInnerHTMLInterceptor 返回 `handled:false, fallback:"parseFragment"`（innerhtml-bridge.mjs:2482-2488）。在纯 JS 模式下回退解析器保留 `<script>` 文本且不执行，DOM 终态应与 Chrome 一致；若本类出现 mismatch 请看具体 diffs（如实体解码、`<p>` 自动闭合、属性序列化顺序）。'],
      ['class', 'planReconcile / buildPlanTree 生成的 `classes` 数组（`staticClasses`）在部分路径会排序，或 `materializeVirtualNode` / `applyVirtualPlanOps` 把 class 写为 `classes.join(" ")`：若 Chrome 原始 innerHTML 属性 class 顺序/空白与写入字符串不同，需核对是 setAttributeGuarded 去重（parseClassTokens）还是模板 class 排序导致。'],
      ['id', '检查 innerhtml-bridge.mjs materializeVirtualNode 对 `id` / `class` / `style` 的写入（:517-523、:546-565）以及 value-guards 对 `_id` 的存储（写入 `_id` 而非 `attrs.id`），核对宿主 `getAttribute("id")` 是否统一读 `_id`。'],
    ],
  },
  {
    match: (m) => m.category === 'coalesce',
    where: 'audit/src/dom-bridge/innerhtml-bridge.mjs',
    hints: [
      ['coalesce', '检查 coalesceSameFrameWrites（:2909-3133）与桥接 coalescer 包装层的屏障触发时机。本 harness 的 coalescer 编排层在 barrier/flush 时调用 innerhtml-bridge 写入，若出现终态差异优先检查 merge 顺序（按目标去重保留最后一次写 seq）与屏障作用域。'],
    ],
  },
  {
    match: (m) => m.category === 'activation',
    where: 'src/dom-bridge/events.mjs 与宿主输入激活层（docs/05 §6.2.1 tree.js:4888-4964 集成点）',
    hints: [
      ['label', '检查宿主激活层 label 转发（label 关联 `for` 或内部 labelable 子元素）与 `ev.defaultPrevented` 取消传播。本桥 `events.mjs` 本身只负责派发（不实现激活行为），因此 activation 类差异来自宿主激活适配层实现与 Chrome HTML 激活规范的差别，非 events.mjs 三阶段算法本身；已在报告口径中显式标注。'],
      ['checkbox', '同上，checkbox checked 翻转时机、preventDefault 回滚、input/change 触发条件属于宿主激活层（对接 `dispatchEventW3C`）而非 events.mjs 核心；建议对照 Chrome 在 detached/connected 节点上的精确规则调整宿主层。'],
    ],
  },
  {
    match: (m) => m.category === 'geometry',
    where: '宿主几何/布局内核（src/dom-bridge/computed-cache.mjs 仅管 _computed 缓存，不产生盒尺寸）',
    hints: [
      ['rect', '纯 JS 几何只近似 absolute/relative 受控样式下的盒模型计算（无完整 CSS 排版引擎）；在 bridge-over-dom-adapter 臂几何来自原生 DOM。若纯 JS 几何有差异属于纯 JS 简化几何近似边界（非 events/value-guards bug）。'],
    ],
  },
];

function suggestForMismatch(m) {
  const group = SUGGESTED_FIX_LOCATIONS.find((g) => g.match(m)) || SUGGESTED_FIX_LOCATIONS[0];
  const joined = m.title + ' ' + m.caseId + ' ' + JSON.stringify(m.diffs || []).slice(0, 600);
  const hints = [];
  for (const [kw, text] of group.hints) {
    if (joined.toLowerCase().includes(kw.toLowerCase())) hints.push(text);
  }
  const unique = Array.from(new Set(hints)).slice(0, 3);
  return { where: group.where, notes: unique.length ? unique : group.hints.slice(0, 1).map((h) => h[1]) };
}

export function renderMarkdownReport(report) {
  const lines = [];
  const total = report.stats.totalCases;
  const pure = report.stats.arms['pure-js-bridge-core'];
  const dom = report.stats.arms['bridge-over-dom-adapter'];

  lines.push(`# DOM Bridge P0 差分验证报告（${report.mission || 'M116'}）`);
  lines.push('');
  lines.push('> **结论口径速读**：本报告测量 `audit` 自有 `src/dom-bridge/` 桥接逻辑与 **腾讯云原版 Chromium 140 真实 DOM** 的同输入差分行为。**不以 typora shim 当 Oracle**（规避 `docs/08` A1/A3/A4/A5 已证实的 shim 缺陷）。**本报告为非正式计时窗的正确性测量**，不作为 M1/M2 性能硬门或 `windowValid=true` 基线证据。');
  lines.push('');
  lines.push('## 1. 关键结果与确定性自检');
  lines.push('');
  lines.push('| 指标 | 结果 |');
  lines.push('|---|---:|');
  lines.push(`| 独立 P0 用例总数（要求 ≥80） | **${total}** |`);
  lines.push(`| \`pure-js-bridge-core\` 通过数 / 通过率（\`bridgeCoreP0PassRate\`） | **${pure.pass}/${total}（${pure.passPercent}%）** |`);
  lines.push(`| \`bridge-over-dom-adapter\` 通过数 / 通过率 | **${dom.pass}/${total}（${dom.passPercent}%）** |`);
  lines.push(`| 原生 Chrome 臂重跑 2 次 trace 完全一致（确定性自检） | **${report.selfCheck.chromeNativeDeterministic ? 'PASS' : 'FAIL'}** |`);
  lines.push(`| \`pure-js-bridge-core\` 本机重跑 2 次一致 | **${report.selfCheck.pureJsCoreDeterministic ? 'PASS' : 'FAIL'}** |`);
  lines.push(`| \`bridge-over-dom-adapter\` 重跑 2 次一致 | **${report.selfCheck.bridgeOverDomAdapterDeterministic ? 'PASS' : 'FAIL'}** |`);
  lines.push(`| 3 个故意注入错的负对照全部判为 mismatch | **${report.selfCheck.negativeControlsAllDetected ? 'PASS' : 'FAIL'}（${report.selfCheck.negativeControlsDetected}/${report.selfCheck.negativeControlsTotal}）** |`);
  lines.push('');

  lines.push('### 1.1 关于 MutationObserver（MO）比对口径的特别说明');
  lines.push('');
  lines.push('MO 是本轮差异的重要来源之一，必须分层看：');
  lines.push('- **同值短路差异（真实桥与 Chrome 差异，已计入 mismatch）**：`setAttribute` 同值、`classList` 无变化写入等，Chrome 会产生 MO 记录，而 audit `value-guards` 有意同值短路不产生记录（docs/05 §6.3.2 已声明的设计取舍）。');
  lines.push('- **innerHTML / activation / coalesce 类的中间态 MO（这些用例 `compareMo=false` 不比对 MO 条数，DOM 终态与事件仍严格比对）**：桥 `makeInnerHTMLInterceptor` 是 keyed-reconcile 桥，内部 `TreeMutationObserver` 与 W3C `MutationObserver` 不是同一机制（docs/08 A4.8 指出 audit 尚未对外暴露标准 `MutationObserver` 构造器）。在 innerHTML / activation / coalesce 类用例上，桥臂 MO 来自 harness 宿主适配器对中间 reconcile DOM 操作的记录，而 Chrome 来自原生 `innerHTML` 解析器，中间态批次天然不同。**因此这些用例严格比对 Chrome 与桥的事件序列、DOM outerHTML/innerHTML/textContent、属性与 dataset 终态，不比对中间态 MO 条数**；即便如此，`innerHTML` 终态差异（注释丢失、CRLF 未归一、HTML5 闭合规则等）仍被如实抓出并计入 mismatch。');
  lines.push('');
  lines.push('## 2. 三种 armMode 的精确代码覆盖边界（诚实披露，绝不混吹）');
  lines.push('');
  lines.push('- **`chrome-native`（Oracle 臂）**：在腾讯云 Linux Chromium `140.0.7339.16`（`viewport=800×700, DPR=1`）页面真实 DOM 中通过 `page.evaluate` 执行同一份 JSON 计划，录制事件轨迹（`type` / 相对 `target` 路径 / 相对 `currentTarget` 路径 / `eventPhase` / `defaultPrevented` / `cancelable` / `cancelBubble`）、每步 DOM `outerHTML`/`innerHTML`/`textContent`/属性/`dataset`/`checked` 快照、原生 `MutationObserver` 回调批次、以及 `getBoundingClientRect`/`offset*` 数值。');
  lines.push('- **`pure-js-bridge-core`（自研桥核心独立臂）**：在**无浏览器 DOM 的纯 JS 宿主模拟层**上执行计划（事件只经 `events.mjs` 的 `addEventListenerW3C`/`removeEventListenerW3C`/`dispatchEventW3C`/`setOnEventHandler`，**绝不调用宿主 `addEventListener`**；属性/class/dataset 走 `value-guards.mjs`；`innerHTML` 走 `describeInnerHTMLInput` + `makeInnerHTMLInterceptor` + `parseTemplate` + `planReconcile`；桥返回 `handled:false` 回退时由纯 JS 片段解析器（复用 `src/reconcile/skeleton.mjs` 的 `tokenizeHtml` 与 `decodeHtmlEntities`）解析为纯 JS 节点；`innerHTML`/`outerHTML` 由纯 JS 序列化器输出）。');
  lines.push('  - **该臂内不由 bridge 模块提供、而由宿主契约/简化模型提供的部分（显式声明）**：① checkbox `checked` 翻转与 `preventDefault` 回滚、label 激活转发、`input`/`change` 触发条件属于 `docs/05 §6.2.1` 指定的宿主输入激活层（`tree.js:4888-4964` 合同层，bridge `events.mjs` 本身只负责派发），在本臂由宿主适配层实现并**通过 `dispatchEventW3C` 派发**；② `MutationObserver` 由 `pure-mo.mjs` 纯 JS 微任务批模型模拟；③ `getBoundingClientRect` 由纯 JS 受控样式盒模型近似计算；④ 完整 HTML5 树构建（table foster parenting、active formatting elements 重建等）在纯 JS 回退解析器中只做常用子集。');
  lines.push('- **`bridge-over-dom-adapter`（原生 DOM 存储适配器臂）**：桥接守卫、事件注册表与 `dispatchEventW3C`、innerHTML 拦截桥跑在**同一套源码**上，但底层存储是包装了原生 DOM 属性的 UINode 适配器；`getBoundingClientRect`、原生 `MutationObserver`、innerHTML 回退解析与 DOM 序列化真值来自**原生 DOM**。');
  lines.push('  - **边界红线**：该臂只能证明「桥守卫 / 事件监听注册与三阶段包装 / innerHTML reconcile 桥在原生 DOM 存储之上未破坏语义」，**绝不把它当成自研 HTML 解析器、自研序列化器或脱离原生 DOM 的全栈等价证明**。');
  lines.push('');
  lines.push('### 2.1 coalesce 覆盖边界（harness 编排 vs 桥合并函数）');
  lines.push('');
  lines.push(`> **诚实披露**：${report.coverageBoundary.coalesceHarnessOrchestrationDisclosure || '未提供 coalesce 边界披露'}`);
  lines.push('');

  lines.push('## 3. 运行环境与纪律核验');
  lines.push('');
  lines.push(`- 远端环境：\`${report.environment.host || 'tencent-cloud audit-tencent'}\`；Chromium 可执行文件：\`${report.environment.executablePath || ''}\`；Playwright：\`${report.environment.playwrightVersion || ''}\`。`);
  lines.push(`- Chromium 启动参数：\`${JSON.stringify(report.environment.chromiumLaunchArgs || ['--no-sandbox'])}\`；串行锁：\`${report.environment.browserLock || 'audit-with-browser-lock'}\`（\`AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900\`）。`);
  lines.push(`- UA：\`${report.environment.userAgent || ''}\`。`);
  lines.push(`- 远端临时目录：每次运行 \`mktemp -d /tmp/dom-p0-verify-XXXXXX\` 创建，跑完在 \`finally\` 中 \`rm -rf\` 清理；不驻留任何 Chromium 进程；不输出任何 token。`);
  lines.push(`- 非正式计时声明：${report.coverageBoundary.formalTimingStatement}`);
  lines.push('');

  lines.push('## 4. 按覆盖类别分组统计');
  lines.push('');
  lines.push('| 覆盖类别 | 用例数 | pure-js-bridge-core 通过 | bridge-over-dom-adapter 通过 |');
  lines.push('|---|---:|---:|---:|');
  for (const cat of Object.keys(CATEGORY_LABELS)) {
    const p = pure.byCategory[cat] || { total: 0, pass: 0 };
    const d = dom.byCategory[cat] || { total: 0, pass: 0 };
    lines.push(`| ${CATEGORY_LABELS[cat]}（\`${cat}\`） | ${p.total} | ${p.pass}/${p.total} | ${d.pass}/${d.total} |`);
  }
  lines.push('');

  lines.push('## 5. 负对照（Negative Controls）与确定性自检明细');
  lines.push('');
  lines.push('对 3 个已确认为 PASS 的原生 Chrome trace 分别注入 3 类已知错误，比较器必须 100% 判为 mismatch：');
  lines.push('');
  for (const nc of report.selfCheck.negativeControls) {
    const desc = nc.faultKind === 'swap-event-order' ? '篡改事件顺序（交换前两条事件记录）'
      : (nc.faultKind === 'drop-once-second-suppression' ? '破坏 once 语义（注入额外一次 once 触发）'
        : '破坏 dataset delete 同步（篡改属性删除结果与终态 outerHTML）');
    lines.push(`- 负对照 #${nc.index}（用例 \`${nc.caseId}\`）：${desc} → clean-vs-clean 自比 \`${nc.selfMatchClean}\`；faulted 被判 mismatch：**${nc.detectedAsMismatch}**；差异示例 \`${JSON.stringify(nc.diffSample[0] || null)}\`。`);
  }
  lines.push('');

  lines.push('## 6. 发现的差异与缺陷清单（如实记录，未修改 `src/dom-bridge/`）');
  lines.push('');
  if (!report.findings || report.findings.length === 0) {
    lines.push('两臂在所有比对维度均 0 mismatch。');
    lines.push('');
  } else {
    lines.push('下面按已核实的根因聚类列出全部差异（共 **' + report.mismatchList.length + '** 条「用例 × armMode」mismatch 记录，归为 **' + report.findings.length + '** 个根因/分组条目）。所有 `src/dom-bridge/` 源码均保持只读未改。');
    lines.push('');
    lines.push('### 6.1 根因总索引');
    lines.push('');
    lines.push('| 编号 | 严重度 | 受影响臂 | 用例数 | 根因概述 | 主要修改位置 |');
    lines.push('|---|---|---|---:|---|---|');
    for (const f of report.findings) {
      const sev = String(f.severity).replace(/\|/g, '/');
      const arms = f.affectedArmModes.map((a) => '`' + a + '`').join(', ');
      lines.push('| ' + f.id + ' | ' + sev + ' | ' + arms + ' | ' + f.affectedCaseIds.length + ' | ' + f.title.replace(/\|/g, '/') + ' | ' + f.location.replace(/\|/g, '/') + ' |');
    }
    lines.push('');
    for (const f of report.findings) {
      lines.push('### ' + f.id + ' · ' + f.title + '（' + f.severity + '）');
      lines.push('');
      lines.push('- **受影响用例（' + f.affectedCaseIds.length + '）**：' + f.affectedCaseIds.map((id) => '`' + id + '`').join('、'));
      lines.push('- **受影响臂（由当次真实 mismatch 计算）**：' + f.affectedArmModes.map((a) => '`' + a + '`').join('、'));
      if (f.caseIdsByArm) {
        for (const arm of f.affectedArmModes) {
          lines.push('- **臂 `' + arm + '` 实际失败用例**：' + (f.caseIdsByArm[arm] || []).map((id) => '`' + id + '`').join('、'));
        }
      }
      if (f.affectedPairs && f.affectedPairs.length) {
        lines.push('- **实际失败（臂 × 用例）对**：' + f.affectedPairs.map((p) => '`' + p + '`').join('、'));
      }
      lines.push('- **建议修改位置**：' + f.location);
      lines.push('- **根因分析**：' + f.rootCause);
      lines.push('- **建议修复方案**：' + f.suggestedFix);
      lines.push('');
      if (Array.isArray(f.residualBreakdown) && f.residualBreakdown.length) {
        lines.push('残差组逐条（臂 × 用例）真实表现：');
        lines.push('');
        lines.push('| 臂 | 用例 | 首条 diff（路径 / Chrome / 桥） | Chrome outerHTML | 桥 outerHTML |');
        lines.push('|---|---|---|---|---|');
        for (const rb of f.residualBreakdown) {
          const d0 = rb.firstDiffs && rb.firstDiffs[0] ? rb.firstDiffs[0] : null;
          const dStr = d0 ? (d0.path + '：' + shortVal(d0.expected, 60) + ' vs ' + shortVal(d0.actual, 60)) : '—';
          lines.push('| `' + rb.armMode + '` | `' + rb.caseId + '` | ' + dStr.replace(/\|/g, '/') + ' | `' + shortVal(rb.chromeOuterHtml, 120) + '` | `' + shortVal(rb.bridgeOuterHtml, 120) + '` |');
        }
        lines.push('');
      }
      for (const ex of f.reproExamples.slice(0, 1)) {
        lines.push('**精确复现示例**：`' + ex.caseId + '` — ' + ex.title + '（armMode=`' + ex.armMode + '`）');
        lines.push('');
        lines.push('操作计划（JSON steps，可直接喂给 `executePlanOnBackend`）：');
        lines.push('```json');
        lines.push(JSON.stringify(ex.reproSteps, null, 2));
        lines.push('```');
        lines.push('期望 vs 实际差异（字段级）：');
        lines.push('');
        lines.push('| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |');
        lines.push('|---|---|---|');
        for (const d of ex.diffs.slice(0, 5)) {
          lines.push('| `' + d.path + '` | `' + shortVal(d.expected) + '` | `' + shortVal(d.actual) + '` |');
        }
        lines.push('');
        const evFmt = (arr) => shortVal(arr.map((e) => (e.label || '') + ':' + e.type + '@' + e.eventPhase + '(dP=' + e.defaultPrevented + ')').slice(0, 16), 280);
        lines.push('- Chrome 事件轨迹：`' + evFmt(ex.chromeEvents) + '`');
        lines.push('- 桥接事件轨迹：`' + evFmt(ex.bridgeEvents) + '`');
        lines.push('- Chrome outerHTML：`' + shortVal(ex.chromeOuterHtml, 280) + '`');
        lines.push('- 桥 outerHTML：`' + shortVal(ex.bridgeOuterHtml, 280) + '`');
        lines.push('');
      }
    }
  }

  lines.push('## 7. 全用例逐条结果总表');
  lines.push('');
  lines.push('| 用例 ID | 类别 | 标题 | pure-js-bridge-core | bridge-over-dom-adapter | Chrome 2 次重跑一致 |');
  lines.push('|---|---|---|---|---|---|');
  for (const c of report.caseResults) {
    lines.push(`| \`${c.caseId}\` | ${c.category} | ${c.title.replace(/\|/g, '/')} | ${c['pure-js-bridge-core'].matched ? 'PASS' : 'MISMATCH'} | ${c['bridge-over-dom-adapter'].matched ? 'PASS' : 'MISMATCH'} | ${c.chromeDeterministic ? '是' : '否'} |`);
  }
  lines.push('');

  return lines.join('\n');
}

function shortVal(v, maxLen = 180) {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  const safe = String(s).replace(/\|/g, '\\|').replace(/\n/g, '\\n');
  return safe.length > maxLen ? safe.slice(0, maxLen) + '…' : safe;
}
