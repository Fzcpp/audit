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
  const moRecordMismatchArms = ['pure-js-bridge-core', 'bridge-over-dom-adapter']
    .filter((arm) => (report.mismatchList || []).some((m) => m.armMode === arm && ['attributes', 'classlist', 'dataset'].includes(m.category)));
  lines.push('MO 是本轮差异的重要来源之一，必须分层看：');
  lines.push('- **属性同值写入与 classList update steps 的 MO 记录（M348 起 pure-js 臂与 Chrome 对齐）**：Chrome 对同值 `setAttribute`、`classList.add/remove/replace` 的 update steps 与受守卫 class 写入仍会投递 `MutationObserver` attributes 记录（`oldValue` 为操作前原始属性串）。M348 后 audit `value-guards` 在同值短路时仍写宿主存储（`attrs`/`_id`/`_classAttr`，一次受守卫 class 调用内的中间写入折叠为单条记录），使 `pure-mo` 投递 Chrome 同款 attributes 记录，同时保持 `changed:false`/`dirty:\'none\'`、不调 `markDirty`/`recordMutation` 钩子、不重载图片的短路契约（详见 docs/05 §6.3.2）。' + (moRecordMismatchArms.length
    ? `本轮仍在 ${moRecordMismatchArms.map((a) => '`' + a + '`').join('、')} 臂观测到 class/属性记录类差异，逐条以第 6 节实际 mismatch 记录为准如实披露（不修饰）。`
    : '本轮两臂均未出现同值/classList update steps 的 MO 记录差异。'));
  lines.push('- **innerHTML / activation / coalesce 类的中间态 MO（这些用例 `compareMo=false` 不比对 MO 条数，DOM 终态与事件仍严格比对）**：桥 `makeInnerHTMLInterceptor` 是 keyed-reconcile 桥，内部 `TreeMutationObserver` 与 W3C `MutationObserver` 不是同一机制（docs/08 A4.8 指出 audit 尚未对外暴露标准 `MutationObserver` 构造器）。在 innerHTML / activation / coalesce 类用例上，桥臂 MO 来自 harness 宿主适配器对中间 reconcile DOM 操作的记录，而 Chrome 来自原生 `innerHTML` 解析器，中间态批次天然不同。**因此这些用例严格比对 Chrome 与桥的事件序列、DOM outerHTML/innerHTML/textContent、属性与 dataset 终态，不比对中间态 MO 条数**；若存在 `innerHTML` 终态差异（注释、换行归一、HTML5 闭合规则等边界）仍会被如实抓出并计入 mismatch。');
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
