import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_ROOT,
  DEFAULT_TARGETS,
  ALLOCATION_LABELS,
  ALLOCATION_WEIGHTS,
  LOOP_DEPTH_WEIGHT_BASE,
  scanHotpathAllocations,
} from './scan-allocations.mjs';
import { runBenchmarkSuite } from './measure-hotpath.mjs';

export const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_OUT_DIR = path.join(AUDIT_ROOT, 'reports', 'hotpath-audit');
export const RESULTS_JSON_NAME = 'hotpath-audit-results.json';
export const REPORT_MD_NAME = 'HOTPATH-AUDIT-REPORT.md';

function fmtNum(v, digits = 1) {
  if (v === null || v === undefined || Number.isNaN(v)) return 'n/a';
  if (v === 0) return '0.0';
  const abs = Math.abs(v);
  if (abs >= 100) return v.toFixed(Math.min(digits, 1));
  return v.toFixed(digits);
}

function fmtBytes(v) {
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KiB`;
  return `${fmtNum(v, 1)} B`;
}

function escapeMd(text) {
  return String(text).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function collectGitMetadata(auditRoot = AUDIT_ROOT) {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: auditRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const status = execFileSync('git', ['status', '--short', '--untracked-files=no'], { cwd: auditRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return { commitSha: sha, worktreeDirtyTracked: status.length > 0 };
  } catch {
    return { commitSha: 'unknown', worktreeDirtyTracked: null };
  }
}

export function buildOptimizationRecommendations(benchmarks = [], supplementary = []) {
  const byId = new Map();
  for (const b of [...(benchmarks || []), ...(supplementary || [])]) {
    byId.set(b.id, b);
  }

  return [
    {
      rank: 1,
      priority: 'P0 — 文本 L1 热路径最大头',
      functionName: 'penRun',
      qualifiedFunction: 'penRun (measureSlotText 内直接调用)',
      fileAndLines: 'src/text-l1/pen-run.mjs:191-461（measureSlotText 调用点 :711-746）',
      evidenceType: '【代码实证 + Node 实测】',
      measured: pickMeasured(byId.get('text-l1-pen-run')),
      supplementaryEvidence: byId.get('supp-pen-run-reuse-out')
        ? `对照探针：仅给 penRun 传入预分配 out 后，heapBytesPerOp 中位数仍约 ${fmtNum(byId.get('supp-pen-run-reuse-out').heapBytesPerOp?.median, 1)} B/op（下降有限）【代码实证 + Node 实测】`
        : '',
      rootCauses: [
        '即使调用方传入 out，penRun 内部仍每次无条件分配 codePointsOf 的 Uint32Array（:213）以及 adv0 / kernPrev / kernNext / glyphAdv / lineBaselines / stepOrigins 共 6 块新 TypedArray（:221-223, :248, :320, :341）。',
        'lineRanges / lineEnds / lineWidths 每次新建普通数组（:296-298），并 push 二元组 [0, n]（:302）或 [lineStart, nextStart]（:325）；最后返回 ~33 键大结果对象（:426-458）且 lineWidths 用 Float32Array.from 再拷一份（:443）。',
        'measureSlotText 每帧先构造 34 键的 penSpec 字面量（:711-744）再调 penRun，最后又新建 17 键外层返回对象（:773-789），差分分支还会调 diffPenPositions 产生另一批数组。',
      ],
      suggestions: [
        '把 adv0 / kernPrev / kernNext / glyphAdv / stepOrigins / lineBaselines 全部并入 PenRunPlanner 或 slot 实例级持久 scratch（按 maxGlyphs 一次性分配并扩容复用），penRun 只读写 scratch 不新建。',
        'codePointsOf 改为先 countCodePoints 再直接写调用方 scratch codePoints，去掉临时 Uint32Array；lineEnds/lineWidths/lineRanges 用预分配 Int32Array/Float32Array 扁平缓冲替代 [s, e] 二元组 push。',
        '提供稳定输出结构：复用调用方 result slot 或模块级双缓冲 result record（在 API 契约允许原地覆写的前提下），把 measureSlotText 的 penSpec 直接改为长驻 slot 内部对象只更新 text/epoch 等少数字段。',
        '固定宽度等宽 HUD 数字（如 HP 三位数字）加专用小路径：codePoints 直接 charCodeAt，跳过 lineWrap 数组构造。',
      ],
    },
    {
      rank: 2,
      priority: 'P0 — 每次 op 1 次 JSON.stringify 的 TextBundle/样式内容寻址',
      functionName: 'textBundleContentKey（及同源 styleContentKey）',
      qualifiedFunction: 'textBundleContentKey / _internTextBundle',
      fileAndLines: 'src/lk2/frame.mjs:551-553（styleContentKey :279-281）；调用方 kernel/session.mjs:_internTextBundle (:550-558)、_registerStyle (:536-548)',
      evidenceType: '【代码实证 + Node 实测】',
      measured: pickMeasured(byId.get('lk2-text-bundle-content-key')),
      supplementaryEvidence: '',
      rootCauses: [
        'textBundleContentKey 每次先 normalizeTextBundle(input) 深拷贝归一化整棵 inline 数组/每个 inline 对象（含默认字段），再 JSON.stringify 成内容 key 字符串（:551-553）。',
        '实测 JSON.stringify 计数钩子确认每次 op 恰好调用 1 次 JSON.stringify（jsonStringifyCallsPerOp=1）；长驻会话 _internTextBundle 在样式/文本 patch 路径频繁走此 key。',
        '字符串 key 本身每次新建，拼接长字符串 hash 比较还引入 UTF-16 字符串堆分配与 Map 字符串哈希开销。',
      ],
      suggestions: [
        '改为增量 FNV-1a / xxHash32 纯数值滚动哈希（逐字段 charCodeAt / 码元直接混入 u32 寄存器），哈希冲突用直接比较 TextBundle 字段解决，彻底去掉 JSON.stringify 和归一化字符串。',
        'normalizeTextBundle 只在外部输入边界做一次性校验与默认值填充；已归一化的 bundle（带不可枚举的符号标记或 WeakSet 记录）在重复传入时跳过完整 normalize 再计算内容哈希。',
        '若确实需要 key，使用整数 key（或 u32×2 拼 BigInt 慎重）而非长 JSON 字符串作 Map 键；对固定文本池按 epoch 缓存 contentId（类似 src/runtime/slots-update.mjs 的 contentIntern 思路但无每次对象分配）。',
      ],
    },
    {
      rank: 3,
      priority: 'P0 — L1 定宽槽写入与 IR 二进制读取的视图/闭包固定成本',
      functionName: 'applySlotOps（及 readU32/readU16/writeU32 等 dataViewOf 用户）',
      qualifiedFunction: 'applySlotOps / dataViewOf',
      fileAndLines: 'src/ir/slots.mjs:87-294（pushDirty :112-116、applyOne :173-290、for..of :292）；src/ir/bytes.mjs:29-31, 49-125',
      evidenceType: '【代码实证 + Node 实测】',
      measured: pickMeasured(byId.get('ir-apply-slot-ops')),
      supplementaryEvidence: byId.get('supp-ir-read-u32')
        ? `对照探针：readU32（每次经 dataViewOf 新建 DataView）实测 heapBytesPerOp 中位 ${fmtNum(byId.get('supp-ir-read-u32').heapBytesPerOp?.median, 1)} B/op，说明单次 DataView 视图对象本身产生真实堆分配【代码实证 + Node 实测】`
        : '',
      rootCauses: [
        'applySlotOps 每次调用新建 pushDirty / requireView / writeF32 / writeU32 / writeI32 / applyOne 等一组闭包（源码扫描在函数内闭包节点密集），并调用 mergeDirtyRanges/新建 dirty 元素对象 { start, end }（pushDirty 每次 dirty.push({ start, end })）。',
        'applySlotOps 末尾 for (const op of ops)（:292）走数组迭代器；每个 op 又进 switch 与多次属性查找。',
        'src/ir/bytes.mjs 的 readU16/U32/I32/F32/F64 与 write* 每次经 dataViewOf() 新建 DataView（:30）；readVarint5 内部还调 readVarint 返回二元数组 [value, nextOffset]（:152-157，靠引擎标量替换才偶尔逃逸消除）。',
      ],
      suggestions: [
        '在 InstanceStore / slot target 构造时缓存按 opcode 分派的扁平处理函数（或直接在 SlotBufferWriter 类方法里 switch，不每次新建闭包）；applyOne 改普通顶层函数传上下文，消除每次 op 新建函数对象。',
        'pushDirty 改写入预分配的 Int32Array 扁平区间池 [start0,end0, start1,end1...]（count 指针推进），仅在外层 finalize 一次性产出区间列表；热循环改用 for (let i=0; i<ops.length; i++) 避免迭代器。',
        'bytes.mjs 为每个传入 buffer 用 WeakMap 缓存非 resize 型 ArrayBuffer 对应的单个 DataView（仅用于 readU*/writeU* 无新分配视图），或在 ByteReader/ByteWriter 中持久持有一个 DataView 实例复用；readVarint5 提供直返 number 的实现（readVarintValue5）供热路径使用。',
      ],
    },
    {
      rank: 4,
      priority: 'P1 — 小规模 reconcile / 写合并的对象树全量重建',
      functionName: 'coalesceWrites（并联动 planReconcile）',
      qualifiedFunction: 'coalesceWrites / planReconcile',
      fileAndLines: 'src/reconcile/reconcile.mjs:858-938（planReconcile）、:997-1075（coalesceWrites）',
      evidenceType: '【代码实证 + Node 实测】',
      measured: pickMeasured(byId.get('reconcile-coalesce-writes')),
      supplementaryEvidence: byId.get('reconcile-plan-small-slot')
        ? `planReconcile 3 节点模板单槽数字变更实测 heapBytesPerOp 中位 ${fmtNum(byId.get('reconcile-plan-small-slot').heapBytesPerOp?.median, 0)} B/op、ns/op 中位 ${fmtNum(byId.get('reconcile-plan-small-slot').nsPerOp?.median, 0)} ns/op【代码实证 + Node 实测】`
        : '',
      rootCauses: [
        'coalesceWrites 每次调用创建 batches/barriers/dropped 三个数组、openBatch/flushBatch 两个闭包、每批 new Map()、Array.from(map.values()).sort(...) 新建数组、map(x => x.write) 再建数组和闭包、多处 batch/marker/stats 字面量对象（:999-1072）。',
        'planReconcile 每次新建 ctx 对象 + Set + WeakMap + Map（:886-897）、zeroCounters 对象、遍历 fragmentCounts keys -> Array.from().sort()（:905）、新建 tree 15 键对象（:909-922）、ops push { op:"reuse", ... }、最终 10 键返回对象（:928-937）。',
      ],
      suggestions: [
        '同帧多次写合并改为按 container 预登记的池化槽位数组（每容器复用一个 { write, seq, dirty } 记录，O(1) 覆盖 write 指针），只在帧末一次遍历 dirty 槽生成写批次，避免 Map + Array.from + sort 链。',
        '把纯文本 HUD 字段更新明确路由到 updateTextSlot（IR 槽位路径）或 contentIntern + writeSlotOps 直写路径，不走虚拟树 diff（planReconcile 的 Set/WeakMap/tree 重建在小规模单槽场景成本远大于一次槽位直写）。',
        '若保留 reconcile 路径，ctx.usedIds / oldIdMap / fragmentCounts 改为可清空复用的 scratch 结构（Map.clear() 复用而非 new），tree 节点池化复用未变分支。',
      ],
    },
    {
      rank: 5,
      priority: 'P1 — 字段映射 parseLengthPx 的字符串管线分配',
      functionName: 'parseLengthPx',
      qualifiedFunction: 'parseLengthPx（及 compileComputedFields 入口）',
      fileAndLines: 'src/field-mapper/values.mjs:528-604（compileComputedFields 在 src/field-mapper/style-to-slots.mjs:1179）',
      evidenceType: '【代码实证 + Node 实测】',
      measured: pickMeasured(byId.get('field-mapper-parse-length-px')),
      supplementaryEvidence: '',
      rootCauses: [
        '每次调用依次执行 normalizeNewlines(raw).trim()、正则 /^calc\\(/i 等 4 次分支 + /var\\(/i.test、lower = text.toLowerCase()、3 个 ^keyword$ 正则 .test、NUM_PREFIX_RE.exec(text)（返回 match 数组）。',
        '对纯数字字符串 "12.5px" 也走完整大小写转换与多正则匹配链，产生临时小写字符串、多个 match 数组与正则结果。',
      ],
      suggestions: [
        '为纯 CSS px 字面量加零分配快路径：手写字符扫描（符号/整数/小数点）解析到 px，后缀逐字符比对 p/x 两个码元，非 px 或特殊关键字再走通用正则慢路径。',
        '先用 charCodeAt 检查括号与关键字首字母，避免每次无条件 text.toLowerCase()（只在遇到含大写字母的 ASCII 区间时才转换，或直接大小写不敏感 charCode 比对）。',
      ],
    },
  ];
}

function pickMeasured(m) {
  if (!m) return null;
  return {
    heapBytesPerOpMedian: round(m.heapBytesPerOp?.median, 3),
    heapBytesPerOpP95: round(m.heapBytesPerOp?.p95, 3),
    nsPerOpMedian: round(m.nsPerOp?.median, 2),
    nsPerOpP95: round(m.nsPerOp?.p95, 2),
    nsPerOpExcludingGcMedian: round(m.nsPerOpExcludingGc?.median, 2),
    jsonStringifyCallsPerOp: round(m.jsonStringifyCallsPerOp, 6),
  };
}

function round(v, digits) {
  if (v === undefined || v === null || !Number.isFinite(v)) return null;
  const factor = 10 ** digits;
  return Math.round(v * factor) / factor;
}

export function buildMarkdownReport(report) {
  const s = report.scan.summary;
  const m = report.benchmarks;
  const lines = [];
  lines.push('# Hot-Path 分配与调用预算审计报告（M103）');
  lines.push('');
  lines.push('## 0. 口径声明与证据分层');
  lines.push('');
  lines.push('- 证据标签遵循 `audit/AGENTS.md`：【代码实证】（静态源码直接证明的事实）、【估算/推断】（由静态权重或经验外推）、【未证实待验】（未经浏览器正式独占窗/真机验证的端到端表现）。');
  lines.push('- **纯 Node 工具**：本审计全程只运行 Node 静态扫描与 Node 子进程基准，**未启动任何浏览器、未连接 SSH、未修改 `src/`、`kernel/` 或 `tools/` 下其他目录源码**（只读扫描 `src/`、`kernel/session.mjs` 作为输入）。');
  lines.push(`- 基准源码基点 commit：\`${report.meta.baseCommitSha}\`；审计文件数 **${s.fileCount}**、识别函数总数 **${s.totalFunctionCount}**、纳入候选热路径函数 **${s.candidateFunctionCount}**、其中有分配候选节点的函数 **${s.functionsWithAllocations}**。【代码实证（静态扫描计数）】`);
  lines.push('- **静态 Top 列表是启发式候选而非「每帧必达」清单**：扫描只证明函数体内词法上出现了分配/昂贵操作节点，不能证明每次帧循环都会执行到该分支；`throw new Error` 等仅在异常路径执行的节点、`options` 默认值对象、冷启动 `createRuntime` 初始化代码同样可能被计入高权重。排名用于缩小排查面，落地优化前必须按调用链确认每帧可达性。');
  lines.push('- **基准阈值口径**：下方表格中的 `0.05ms（50,000ns）` 只是本工具自设的对照参考预算，用来把 ns/op 数量级放在同一尺度下阅读；**它不是本工具判定的正式硬门，也不替代 `docs/06` 的 M1 硬门**（`docs/06` M1 正式硬门要求定宽数值 HUD 槽 L1 更新在浏览器正式 `windowValid=true` 窗内 `kernel_step=0`、`measureText=0`、单槽 JS `≤0.05ms`，本次纯 Node 测量不宣称该门达标）。');
  lines.push('');

  lines.push('## 1. 静态分配扫描');
  lines.push('');
  lines.push('### 1.1 覆盖范围与默认规则');
  lines.push('');
  const scanTargets = report.scan.targets && report.scan.targets.length ? report.scan.targets : DEFAULT_TARGETS;
  lines.push(`- 默认扫描目标（相对 \`audit/\`）：\`${scanTargets.join('`, `')}\`，排除路径含 \`test/\` 或 \`*.test.mjs\` 的文件。`);
  const missingTargets = report.scan.summary.missingTargets || report.scan.missingTargets || [];
  if (missingTargets.length) {
    lines.push(`- **未找到的目标（本次扫描未覆盖，不计为「干净」）**：${missingTargets.map((t) => `\`${t}\``).join(', ')}。【代码实证（collectTargetFiles 缺失披露）】`);
  }
  const skippedTargets = report.scan.summary.skippedTargets || report.scan.skippedTargets || [];
  if (skippedTargets.length) {
    lines.push(`- **存在但被扫描规则过滤的目标（本次扫描未覆盖，不计为「干净」）**：${skippedTargets.map((t) => `\`${t}\``).join(', ')}（非 \`.mjs\` 文件或命中 \`test/\` / \`*.test.mjs\` 排除规则）。【代码实证（collectTargetFiles 过滤披露）】`);
  }
  lines.push('- 默认候选热路径函数规则：导出函数（`export function` / 导出的顶层函数表达式与箭头函数绑定）、类方法或函数名匹配 `update|write|pack|apply|penRun|measure|flush|step|merge|read|view|build`（不区分大小写）、以及 `kernel/session.mjs` 中的 `mountTree` / `updateDelta` / `_applyPatchToModel` / `_runDeltaBatch` 等热路径段；CLI 支持 `--entry <名称或正则>` 追加指定入口。');
  lines.push(`- 权重公式：\`weight = baseWeight × ${LOOP_DEPTH_WEIGHT_BASE}^loopDepth\`（1 层循环 ×${LOOP_DEPTH_WEIGHT_BASE}，2 层 ×100）。函数体直属节点计入该函数 \`allocScore\`，嵌套函数/闭包体内节点归嵌套函数自身统计（外层函数仅计一次 \`closure\` 创建）。`);
  lines.push('');
  lines.push('#### 静态权重表（工具自设启发式权重）');
  lines.push('');
  lines.push('| 节点类型 | 含义 | 基础权重 |');
  lines.push('| --- | --- | ---: |');
  for (const [k, w] of Object.entries(ALLOCATION_WEIGHTS)) {
    lines.push(`| \`${k}\` | ${escapeMd(ALLOCATION_LABELS[k])} | ${w} |`);
  }
  lines.push('');
  lines.push('词法处理规则【代码实证】：跳过 `//` 与 `/* */` 注释、`\'...\'`/`"..."` 字符串与正则字面量；模板字符串把 `${...}` 表达式内的代码切回普通 token 扫描（因此 `${JSON.stringify(x)}` 能被抓到），模板正文中的 `{}`、`.map`、`JSON.stringify` 字样不会被误报；`/` 与正则用前驱 token 判定（`/` 后遇到标识符 `;` 等非正则字符时回退按除法处理），块语句 `{}` 与解构绑定 `{ a }` 不计入对象字面量（解构参数默认值 `opts = {}` 单独标为 `param-default` 上下文）。');
  lines.push('');

  lines.push('### 1.2 类型汇总（候选热路径函数内）');
  lines.push('');
  lines.push('| 类型 | 出现次数 | 加权总分 |');
  lines.push('| --- | ---: | ---: |');
  const typeEntries = Object.entries(s.typeTotals).sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]));
  for (const [t, info] of typeEntries) {
    if (info.count === 0) continue;
    lines.push(`| \`${t}\` | ${info.count} | ${info.score} |`);
  }
  lines.push('');

  lines.push('### 1.3 Top-20 分配热点函数（按 allocScore）');
  lines.push('');
  lines.push('| 排名 | 文件:行号 | 所在函数 | allocScore | 分配/操作次数 | 主要类型计数 |');
  lines.push('| ---: | --- | --- | ---: | ---: | --- |');
  for (let i = 0; i < s.topFunctions.length; i++) {
    const f = s.topFunctions[i];
    const typeStr = Object.entries(f.countsByType).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${k}:${v}`).join(', ');
    lines.push(`| ${i + 1} | \`${f.path}:${f.line}\` | \`${escapeMd(f.qualifiedName)}\` | ${f.allocScore} | ${f.allocCount} | ${typeStr} |`);
  }
  lines.push('');
  lines.push('> 注意：上表高排名项中包含大量 `throw new TypeError/RangeError(...)` 异常分支里的 `new-object` 与消息模板字符串（例如 `AuditKernelSession._applyPatchToModel`），这类节点静态权重高（循环内 ×10）但正常帧路径不执行。因此下面同时给出「全部静态权重 Top-20」与「剔除 throw 异常分支后的 Top-20」，后者更接近正常路径候选。');
  lines.push('');

  lines.push('#### 1.3b 剔除 throw 异常分支后的 Top-20 函数（更接近正常执行路径候选）');
  lines.push('');
  lines.push('| 排名 | 文件:行号 | 所在函数 | 非 throw allocScore | 总 allocScore | 主要类型计数 |');
  lines.push('| ---: | --- | --- | ---: | ---: | --- |');
  for (let i = 0; i < s.topFunctionsExcludingThrow.length; i++) {
    const f = s.topFunctionsExcludingThrow[i];
    const typeStr = Object.entries(f.countsByType).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${k}:${v}`).join(', ');
    lines.push(`| ${i + 1} | \`${f.path}:${f.line}\` | \`${escapeMd(f.qualifiedName)}\` | ${f.nonThrowAllocScore} | ${f.allocScore} | ${typeStr} |`);
  }
  lines.push('');

  lines.push('### 1.4 Top-20 单点分配热点（精确到 文件:行号、函数、分配类型、是否在循环内）');
  lines.push('');
  lines.push('主表列出剔除 `throw` 异常分支后的 Top-20 正常路径候选节点（全部含 throw 的原始 Top-20 保留在 JSON `scan.summary.topOffenders`）：');
  lines.push('');
  lines.push('| 排名 | 文件:行号 | 所在函数 | 分配类型 | 循环深度 | 是否在循环内 | 加权分 | 源码片段 |');
  lines.push('| ---: | --- | --- | --- | ---: | --- | ---: | --- |');
  for (let i = 0; i < s.topOffendersExcludingThrow.length; i++) {
    const o = s.topOffendersExcludingThrow[i];
    lines.push(`| ${i + 1} | \`${o.path}:${o.line}\` | \`${escapeMd(o.function)}\` | \`${o.type}\` | ${o.loopDepth} | ${o.inLoop ? '是' : '否'} | ${o.weight} | \`${escapeMd(o.snippet)}\` |`);
  }
  lines.push('');

  lines.push('## 2. 真实热路径函数基准与分配侧信道');
  lines.push('');
  if (!m) {
    lines.push('本次运行使用 `--skip-measure` 或未执行基准，未生成实测表。');
    lines.push('');
  } else {
    lines.push('### 2.1 测量方法与 GC/噪声口径');
    lines.push('');
    lines.push(`- 环境：Node \`${m.environment.nodeVersion}\`，平台 \`${m.environment.platform}/${m.environment.arch}\`，CPU \`${escapeMd(m.environment.cpuModel)}\`（${m.environment.cpuCount} 逻辑核），子进程 \`--expose-gc\`（可用：${m.environment.exposeGc}），固定 semi-space \`--max-semi-space-size=${m.environment.semiSpaceSizeMb} --min-semi-space-size=${m.environment.semiSpaceSizeMb}\`，老生代上限 \`--max-old-space-size=${m.environment.maxOldSpaceSizeMb ?? 1024}\`。【代码实证（运行环境）】`);
    lines.push(`- **堆增长通道（\`heapBytesPerOp\`）**：${m.methodology.heapChannel}【代码实证（工具方法）】`);
    lines.push(`- **计时通道（\`ns/op\`）**：${m.methodology.timingChannel}【代码实证（工具方法）】`);
    lines.push(`- **\`JSON.stringify\` 计数钩子**：${m.methodology.jsonStringifyChannel}【代码实证（工具方法）】`);
    lines.push(`- **噪声与非正式硬门声明**：${m.methodology.noiseAndValidityCaveat}【未证实待验】指浏览器帧内端到端表现需正式窗另验；本表所有 ns/op 与 heapBytesPerOp 均为【Node 实测（非浏览器正式硬门窗）】。`);
    lines.push('');

    lines.push(`### 2.2 ${m.benchmarks.length} 个真实热路径函数实测结果表`);
    lines.push('');
    lines.push('> 口径对齐说明：任务单同时出现「每千次操作堆增长字节数」字样与 `heapBytesPerOp` 字段名，两者存在 1000 倍歧义。本报告主口径以 `heapBytesPerOp` 字段名与「单次操作均摊」为准（`(批后heapUsed - 批前heapUsed) / B`），并同时给出每千次操作列 `KB/千次操作` 供直接换算核对。');
    lines.push('');
    lines.push('| # | 函数（模块） | 角色 / 固定输入口径 | heapBytesPerOp 中位（p95），B/op | KB/千次操作（中位） | ns/op 中位（p95） | 扣批内GC后 ns/op 中位 | JSON.stringify / op |');
    lines.push('| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: |');
    for (let i = 0; i < m.benchmarks.length; i++) {
      const b = m.benchmarks[i];
      const label = b.qualifiedName && b.qualifiedName !== b.name ? `${b.name} (${b.modulePath})` : `${b.name} (${b.modulePath})`;
      lines.push(`| ${i + 1} | \`${escapeMd(label)}\` | ${escapeMd(b.inputNote)} | **${fmtNum(b.heapBytesPerOp?.median, 1)}**（${fmtNum(b.heapBytesPerOp?.p95, 1)}） | ${fmtNum(b.heapBytesPerOp?.median != null ? b.heapBytesPerOp.median / 1024 * 1000 : undefined, 1)} KiB | **${fmtNum(b.nsPerOp?.median, 1)}**（${fmtNum(b.nsPerOp?.p95, 1)}） | ${fmtNum(b.nsPerOpExcludingGc?.median, 1)} | ${b.jsonStringifyCallsPerOp} |`);
    }
    lines.push('');
    const hookRestoredCount = m.benchmarks.filter((b) => b.jsonHookRestored).length;
    lines.push(`本次 ${m.benchmarks.length} 个基准中 ${hookRestoredCount}/${m.benchmarks.length} 个基准已恢复原引用（\`jsonHookRestored=true\` 计入分子）。【代码实证（运行断言计数）】`);
    lines.push('');
    lines.push('如何阅读上表的关键点【代码实证 + 推断】：');
    lines.push('');
    lines.push(`- \`heapBytesPerOp\` 是「批前后 \`heapUsed\` 净差 ÷ 批次数」：当一批内部分死亡对象刚好在批内被 Scavenge 清掉时，净差会低于真实分配速率（因此堆差口径是分配量下限，与 \`nsPerOp\` 和源码静态分配节点交叉验证）。worker 使用 ${m.environment.semiSpaceSizeMb}MB 小 nursery 与有界老生代上限控制 GC 行为，详见 JSON 中 \`heapPhaseInBatchGcMsSamples\`。`);
    const budgetNs = 50000;
    const slowest = m.benchmarks.slice().sort((a, b) => (b.nsPerOp?.median ?? -1) - (a.nsPerOp?.median ?? -1))[0];
    const overBudget = m.benchmarks.filter((b) => Number.isFinite(b.nsPerOp?.median) && b.nsPerOp.median > budgetNs);
    if (slowest) {
      if (overBudget.length === 0) {
        lines.push(`- 自设参考预算 0.05ms（50,000ns/op）在本次 Node 环境没有被任何一个基准触及（最慢项 \`${slowest.name}\` 中位 ${fmtNum(slowest.nsPerOp?.median, 1)} ns/op）。`);
      } else {
        lines.push(`- 自设参考预算 0.05ms（50,000ns/op）在本次 Node 环境被 ${overBudget.length}/${m.benchmarks.length} 个基准超过：${overBudget.map((b) => `\`${b.name}\` 中位 ${fmtNum(b.nsPerOp.median, 1)} ns/op`).join('、')}；最慢项 \`${slowest.name}\` 中位 ${fmtNum(slowest.nsPerOp?.median, 1)} ns/op。`);
      }
    }
    const penRunBench = m.benchmarks.find((b) => b.id === 'text-l1-pen-run' || b.name === 'penRun');
    const measureBench = m.benchmarks.find((b) => b.id === 'text-l1-measure-slot-text' || b.name === 'measureSlotText');
    if (penRunBench || measureBench) {
      const parts = [];
      if (penRunBench) parts.push(`\`penRun\` 每 op 中位堆分配约 ${fmtNum(penRunBench.heapBytesPerOp?.median, 1)} B（≈ ${fmtNum((penRunBench.heapBytesPerOp?.median ?? 0) / 1024, 1)} KiB）`);
      if (measureBench) parts.push(`\`measureSlotText\` 每 op 中位堆分配约 ${fmtNum(measureBench.heapBytesPerOp?.median, 1)} B（≈ ${fmtNum((measureBench.heapBytesPerOp?.median ?? 0) / 1024, 1)} KiB）`);
      lines.push(`- ${parts.join('、')}，在浏览器 60fps 高频 HUD 更新下意味着每帧每槽数千字节垃圾、秒级数十 MB GC 压力，与「帧内 0 GC 压力」目标直接冲突。具体浏览器 L1 槽 ≤0.05ms 是否达标仍需在浏览器正式窗按 \`docs/06\` §7 \`m1-hud-l1-slot-burst\` 验收【未证实待验】。`);
    }
    lines.push('');

    if (m.supplementaryProbes && m.supplementaryProbes.length) {
      lines.push('### 2.3 附加对照探针（不计入主表，用来验证改造假设）');
      lines.push('');
      lines.push('| 对照探针 | 说明 | heapBytesPerOp 中位（p95） | ns/op 中位（p95） |');
      lines.push('| --- | --- | ---: | ---: |');
      for (const p of m.supplementaryProbes) {
        lines.push(`| \`${escapeMd(p.name)} (${p.modulePath})\` | ${escapeMd(p.inputNote)} | ${fmtNum(p.heapBytesPerOp?.median, 1)}（${fmtNum(p.heapBytesPerOp?.p95, 1)}） | ${fmtNum(p.nsPerOp?.median, 1)}（${fmtNum(p.nsPerOp?.p95, 1)}） |`);
      }
      lines.push('');
    }
  }

  lines.push('## 3. 最值得优先做零分配改造的 5 个具体函数与建议');
  lines.push('');
  lines.push('以下仅给出改造建议与证据，本任务未修改这些目标模块源码。收益数字除已实测项外均属【估算/推断】。');
  lines.push('');
  for (const rec of report.recommendations) {
    lines.push(`### ${rec.rank}. ${rec.functionName}`);
    lines.push('');
    lines.push(`- 位置：\`${rec.fileAndLines}\` —— ${rec.priority}`);
    lines.push(`- 证据分层：${rec.evidenceType}`);
    if (rec.measured) {
      lines.push(`- 本机 Node 实测：\`heapBytesPerOp\` 中位 **${fmtNum(rec.measured.heapBytesPerOpMedian, 1)} B/op**（p95 ${fmtNum(rec.measured.heapBytesPerOpP95, 1)}），\`ns/op\` 中位 **${fmtNum(rec.measured.nsPerOpMedian, 1)}**（p95 ${fmtNum(rec.measured.nsPerOpP95, 1)}），JSON.stringify 调用 **${rec.measured.jsonStringifyCallsPerOp} 次/op**。`);
    }
    if (rec.supplementaryEvidence) lines.push(`- 补充对照：${rec.supplementaryEvidence}`);
    lines.push('- 根因（【代码实证】源码行号核对）：');
    for (const r of rec.rootCauses) lines.push(`  - ${r}`);
    lines.push('- 改造建议（【估算/推断】预期收益，需改后重跑本基准对比验证）：');
    for (const s of rec.suggestions) lines.push(`  - ${s}`);
    lines.push('');
  }

  lines.push('## 4. 复现方式');
  lines.push('');
  lines.push('```bash');
  lines.push('cd audit');
  lines.push('# 1. 纯静态扫描（输出 JSON 到 stdout）');
  lines.push('node tools/hotpath-audit/scan-allocations.mjs');
  lines.push('');
  lines.push('# 2. 纯基准测量（自动 spawn --expose-gc 子进程）');
  lines.push('node tools/hotpath-audit/measure-hotpath.mjs');
  lines.push('');
  lines.push('# 3. 一次生成两份正式产物到 reports/hotpath-audit/');
  lines.push('node tools/hotpath-audit/run-audit.mjs');
  lines.push('');
  lines.push('# 4. 单测与全量门');
  lines.push('node --test test/hotpath-audit/*.test.mjs');
  lines.push('npm test');
  lines.push('```');
  lines.push('');
  lines.push('产物文件：');
  lines.push(`- \`reports/hotpath-audit/${RESULTS_JSON_NAME}\`：完整机器可读结果（扫描全量函数/节点明细、15 批原始样本、JSON.stringify 计数、建议元数据）。`);
  lines.push(`- \`reports/hotpath-audit/${REPORT_MD_NAME}\`：本报告。`);
  lines.push('');
  return lines.join('\n');
}

export async function runFullAudit(options = {}) {
  const auditRoot = path.resolve(options.auditRoot || AUDIT_ROOT);
  const outDir = path.resolve(options.outDir || DEFAULT_OUT_DIR);
  const writeFiles = options.writeFiles !== false;
  const topLimit = options.topLimit === undefined || options.topLimit === null ? 20 : options.topLimit;

  const scan = scanHotpathAllocations({
    auditRoot,
    targets: options.targets !== undefined ? options.targets : DEFAULT_TARGETS,
    files: options.files,
    entries: options.entries,
    topLimit,
  });

  let benchmarks = null;
  if (options.benchmarks !== undefined && options.benchmarks !== null) {
    benchmarks = options.benchmarks;
  } else if (!options.skipMeasure) {
    benchmarks = await runBenchmarkSuite({
      auditRoot,
      iterations: options.iterations,
      warmupBatches: options.warmupBatches,
      batches: options.batches,
      semiSpaceSizeMb: options.semiSpaceSizeMb,
      maxOldSpaceSizeMb: options.maxOldSpaceSizeMb,
    });
  }

  const meta = options.deterministicMeta
    ? { baseCommitSha: 'deterministic', generatedAt: '1970-01-01T00:00:00.000Z', worktreeDirtyTracked: false }
    : { baseCommitSha: collectGitMetadata(auditRoot).commitSha, generatedAt: new Date().toISOString(), worktreeDirtyTracked: collectGitMetadata(auditRoot).worktreeDirtyTracked };

  const report = {
    schemaVersion: 1,
    kind: 'hotpath-audit-report',
    mission: 'M103',
    meta,
    scopeNote: '只读扫描 src/runtime、src/text-l1、src/text-pack、src/ir、src/render-plan、src/scene-assembler、src/lk2 与 kernel/session.mjs；不修改任何被审计模块源码。',
    scan,
    benchmarks,
    recommendations: buildOptimizationRecommendations(benchmarks ? benchmarks.benchmarks : [], benchmarks ? benchmarks.supplementaryProbes : []),
  };

  const jsonText = JSON.stringify(report, null, 2) + '\n';
  const markdownText = buildMarkdownReport(report);
  if (writeFiles) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, RESULTS_JSON_NAME), jsonText, 'utf8');
    fs.writeFileSync(path.join(outDir, REPORT_MD_NAME), markdownText, 'utf8');
  }
  return { report, jsonText, markdownText, outDir };
}

function parseCliArgs(argv) {
  const opts = {
    outDir: DEFAULT_OUT_DIR,
    skipMeasure: false,
    targets: undefined,
    entries: [],
    topLimit: 20,
    iterations: undefined,
    batches: undefined,
    warmupBatches: undefined,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') { opts.help = true; continue; }
    if (raw === '--skip-measure' || raw === '--static-only') { opts.skipMeasure = true; continue; }
    const eq = raw.indexOf('=');
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    const val = () => {
      if (inline !== undefined) return inline;
      i += 1;
      return argv[i];
    };
    if (flag === '--out') opts.outDir = path.resolve(val());
    else if (flag === '--targets') opts.targets = val().split(',').map((s) => s.trim()).filter(Boolean);
    else if (flag === '--entry') opts.entries.push(...val().split(',').map((s) => s.trim()).filter(Boolean));
    else if (flag === '--top') opts.topLimit = Number(val());
    else if (flag === '--iterations') opts.iterations = Number(val());
    else if (flag === '--batches') opts.batches = Number(val());
    else if (flag === '--warmup-batches') opts.warmupBatches = Number(val());
    else throw new Error(`Unknown option: ${flag}`);
  }
  return opts;
}

if (path.resolve(process.argv[1] || '') === path.resolve(fileURLToPath(import.meta.url))) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write('Usage: node tools/hotpath-audit/run-audit.mjs [--out <dir>] [--skip-measure] [--targets dirOrFile1,dirOrFile2] [--entry name] [--iterations 20000]\n');
  } else {
    const { report, outDir } = await runFullAudit({
      outDir: opts.outDir,
      skipMeasure: opts.skipMeasure,
      targets: opts.targets,
      entries: opts.entries,
      topLimit: opts.topLimit,
      iterations: opts.iterations,
      batches: opts.batches,
      warmupBatches: opts.warmupBatches,
    });
    process.stderr.write(`Wrote hotpath-audit report to ${outDir} (${report.scan.summary.fileCount} files scanned, ${report.scan.summary.candidateFunctionCount} hot candidates, benchmarks=${report.benchmarks ? report.benchmarks.benchmarks.length : 0})\n`);
  }
}
