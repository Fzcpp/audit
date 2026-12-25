import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FOUR_BLOCKS, FOUR_BLOCK_LABELS, summarize } from './stats.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

const MEDIANS_ROWS = ['frameMs', 'layoutMs', 'collectMs', 'paintMs', 'drawMs', 'syncMs', 'pointerUpSyncMs', 'rowT', 'wallToSettled'];

export function computeFourBlockCoreSummary(records, options = {}) {
  const requestedCeiling = options?.loadCeilingPct;
  const loadCeilingPct = (typeof requestedCeiling === 'number' && Number.isFinite(requestedCeiling) && requestedCeiling >= 0)
    ? Math.min(requestedCeiling, 60)
    : 60;
  const loadPassing = (records || []).filter(
    (r) => r && r.assertOk === true && r.targetVisibleEnd === true && r.peak && typeof r.peak.frameMs === 'number' && Number.isFinite(r.peak.frameMs)
      && (r.loadPct === null || r.loadPct === undefined || (typeof r.loadPct === 'number' && Number.isFinite(r.loadPct) && r.loadPct < loadCeilingPct)),
  );
  const buildBlock = (block, list) => {
    const sub = list.filter((r) => r.block === block);
    const out = { n: sub.length };
    for (const k of MEDIANS_ROWS) {
      out[k] = summarize(sub.map((r) => (k === 'pointerUpSyncMs' ? r.pointerUpSyncMs : (MEDIANS_ROWS.includes(k) && k !== 'frameMs' && k !== 'layoutMs' && k !== 'collectMs' && k !== 'paintMs' && k !== 'drawMs' && k !== 'syncMs' ? r[k] : (k === 'frameMs' || k === 'layoutMs' || k === 'collectMs' || k === 'paintMs' || k === 'drawMs' ? r.peak?.[k] : r[k])))));
    }
    const dVals = sub.map((r) => Number(r.peak.paintMs) - Number(r.peak.collectMs));
    const remVals = sub.map((r) => Number(r.peak.frameMs) - Number(r.peak.layoutMs) - Number(r.peak.paintMs));
    out.D = summarize(dVals);
    out.remainderMs = summarize(remVals);
    out.backdropNMedian = summarize(sub.map((r) => r.peak.diagBackdropN)).median;
    out.backdropMsMedian = summarize(sub.map((r) => r.peak.diagBackdropMs)).median;
    return out;
  };
  const blocks = {};
  for (const b of FOUR_BLOCKS) blocks[b] = buildBlock(b, records || []);
  const loadPassingBlocks = {};
  for (const b of FOUR_BLOCKS) loadPassingBlocks[b] = buildBlock(b, loadPassing);
  return {
    caveat: '非正式达标窗参考值，不作为 M0b 硬门通过证据（所属正式窗 windowValid=false）',
    loadCeilingPct,
    allFunctionalSamplesCount: (records || []).filter((r) => r.assertOk && r.targetVisibleEnd).length,
    loadPassingSamplesCount: loadPassing.length,
    blocks,
    loadPassingBlocks,
  };
}

function summarizeOuterForReport(m, tag) {
  const probeBrief = (p) => p ? {
    label: p.label,
    maxDeviationPct: p.maxDeviationPct,
    pass: p.pass,
    ratios: p.ratios,
    primaryUs: p.primaryUs,
  } : null;
  return {
    runTag: m.runTag || tag,
    windowValid: m.windowValid === true,
    windowValidFailedChecks: m.windowValidFailedChecks || [],
    windowValidChecks: m.windowValidChecks || {},
    drainTimedOut: m.drainTimedOut,
    waitForQuietSec: m.waitForQuietSec,
    slotsBeforeLock: m.slotsBeforeLock,
    preSlotsBeforeLock: m.preSlotsBeforeLock,
    postSlotsBeforeRelease: m.postSlotsBeforeRelease,
    preChromeCount: m.preChromeCount,
    postChromeCount: m.postChromeCount,
    foreignChromeMax: m.foreignChromeMax,
    lockCreatedByWrapper: m.lockCreatedByWrapper,
    lockHeldThroughout: m.lockHeldThroughout,
    lockHeldThroughoutOuterRun: m.lockHeldThroughoutOuterRun,
    lockMissingDuringRunCount: m.lockMissingDuringRunCount,
    outerLockMissingCount: m.outerLockMissingCount,
    lockReleased: m.lockReleased,
    lockExistsAfterRelease: m.lockExistsAfterRelease,
    lockReleaseFileName: m.lockReleaseInfo?.releasedFileName || null,
    scriptExitCode: m.scriptExitCode,
    pageErrorsTotal: m.pageErrorsTotal,
    contextsOpenAtEnd: m.contextsOpenAtEnd,
    openContextsAfterClose: m.openContextsAfterClose,
    contextLeakMax: m.contextLeakMax,
    functionalPass: m.functionalPass,
    sampleCounts: m.sampleCounts,
    maxLoadPctObserved: m.maxLoadPctObserved,
    allLoadsOk: m.allLoadsOk,
    probesPass: m.probesPass,
    preWindow: probeBrief(m.probes?.preWindow),
    postWindow: probeBrief(m.probes?.postWindow),
    preLock: probeBrief(m.probes?.preLock),
    preWindowPrimaryUs: m.probes?.preWindow?.primaryUs ?? null,
    postWindowPrimaryUs: m.probes?.postWindow?.primaryUs ?? null,
    inLockPostOverPreRatio: m.inLockPostDriftRatio,
    outerPreCpuPrimaryMs: m.probes?.outerPreCpu?.primaryMs ?? null,
    outerPostCpuPrimaryMs: m.probes?.outerPostCpu?.primaryMs ?? null,
    outerPostOverPreCpuRatio: m.outerPostDriftRatio,
    postDriftRatio: m.postDriftRatio,
    startedAt: m.startedAt,
    finishedAt: m.finishedAt,
    fatalError: m.fatalError,
  };
}

export function buildCombinedReport({ attempt1, attempt2 }) {
  const a1Summary = attempt1.runnerResult.bare ? computeFourBlockCoreSummary(attempt1.runnerResult.bare.records) : null;
  const a2Summary = attempt2.runnerResult.bare ? computeFourBlockCoreSummary(attempt2.runnerResult.bare.records) : null;
  const attempts = [
    {
      attempt: 1,
      outerMeta: summarizeOuterForReport(attempt1.outerMeta, 'formal-attempt-1'),
      fullOuterMeta: attempt1.outerMeta,
      buildVerification: attempt1.fullReport.buildVerification || null,
      referenceFourBlocks: a1Summary,
      traceDiagnosticSummary: attempt1.runnerResult.traceDiagnostic?.summary || null,
      environment: attempt1.runnerResult.environment || null,
    },
    {
      attempt: 2,
      outerMeta: summarizeOuterForReport(attempt2.outerMeta, 'formal-attempt-2'),
      fullOuterMeta: attempt2.outerMeta,
      buildVerification: attempt2.fullReport.buildVerification || null,
      referenceFourBlocks: a2Summary,
      traceDiagnosticSummary: attempt2.runnerResult.traceDiagnostic?.summary || null,
      environment: attempt2.runnerResult.environment || null,
    },
  ];
  const primaryRef = a2Summary?.blocks || {};
  return {
    schemaVersion: 1,
    mission: 'M34',
    name: 'c8b2f04-four-blocks',
    commit: 'c8b2f0486828f30492b4a9345bcd1f486a4a868e',
    shortCommit: 'c8b2f04',
    generatedAt: new Date().toISOString(),
    windowValid: false,
    status: 'invalid-windows-reference-only',
    statusLabel: '连续两次正式窗 windowValid=false：全部读数仅作无效窗参考，不作为 M0b 干净基线或硬门通过证据',
    windowValidLabel: '无效窗仅参考（windowValid=false）',
    summary: {
      windowValid: false,
      formalAttemptsExecuted: 2,
      formalAttemptsWindowValidTrue: 0,
      referenceSourceAttempt: 2,
      coldDeckFrameMsRefMedian: primaryRef['cold-deck']?.frameMs?.median ?? null,
      coldBattleFrameMsRefMedian: primaryRef['cold-battle']?.frameMs?.median ?? null,
      steadyDeckFrameMsRefMedian: primaryRef['steady-deck']?.frameMs?.median ?? null,
      steadyBattleFrameMsRefMedian: primaryRef['steady-battle']?.frameMs?.median ?? null,
      coldDeckSyncMsRefMedian: primaryRef['cold-deck']?.syncMs?.median ?? null,
      coldBattleSyncMsRefMedian: primaryRef['cold-battle']?.syncMs?.median ?? null,
      steadyDeckSyncMsRefMedian: primaryRef['steady-deck']?.syncMs?.median ?? null,
      steadyBattleSyncMsRefMedian: primaryRef['steady-battle']?.syncMs?.median ?? null,
      attempt1FailedChecks: attempts[0].outerMeta.windowValidFailedChecks,
      attempt2FailedChecks: attempts[1].outerMeta.windowValidFailedChecks,
    },
    caveats: buildCaveats(),
    referenceFourBlocks: a2Summary,
    comparisonVsEb90fb9: attempt2.fullReport.bare?.comparisonVsEb90fb9 || attempt2.runnerResult.bare?.comparisonVsEb90fb9 || null,
    attempts,
  };
}

export function buildCaveats() {
  return [
    '两次正式持锁窗 windowValid 均为 false，按协议停止重跑，未放宽任何 docs/06 §4.3 硬门。',
    'Attempt-1 第 7 对附近 loads 出现 >30（maxLoadPctObserved=74.64%，按 loadPct>=60 规则剔除 2 个冷样本）且 postWindow 6 指标比值一致变慢 ~48%（maxDev=50.6%）；锁外纯 Node CPU post/pre=0.9636。关于外部进程干扰：早前转述的 M35 run-mountir 干扰区间「19:26:27–19:30」取自其槽位 acquiredAt 时间戳，晚于本次 Attempt-1 锁释放（19:26:24.716，postWindow 结束于本地 19:26:24.715、全部结束于 19:26:25.198），不作为第 7 对/postWindow 干扰窗证据（该 runner 进程本身启动于 19:22:56 并先等待槽位锁 210s，其在等待期的活动与当时系统其他负载是否构成干扰无法从现有落盘数据确证，如实记为外部负载来源未完全定因）。',
    'attempt-2 失败主因：foreignChromeMax=0、锁全程归属正确、负载峰值仅 34.77%、样本 0 剔除且全部功能断言通过，但跑完 7.5 分钟高负载测量后 postWindow 单次探针相对冻结基线 maxDev=51.2%（6 指标比值 1.459–1.512），锁内 post/pre 比值 1.2174（在 [0.75,1.25] 内），锁外纯 CPU 固定循环 post/pre 比值为 1.3069（超出 ±25%），probesPass 与 postDriftWithinThreshold 不成立。preWindow 本身已在基线 1.20 附近（maxDev 23.9%），锁尾热节流/功耗预算回落使比值越过 1.25 基线水位线。',
    '互斥 Lp-K-C-D 说明：裸跑不开 __typoraLayoutTrace，lastFrame 无 kernelMs，报告互斥四项 layoutMs（含 K）+ C + D + 余量；插桩轮 drainTrace 把两次 rAF tick 之间产生的所有 trace（含事件循环同步处理期间发生的 layout 调用）归并到下一行，与该行峰值 layoutMs 未必属于同一次布局调用，因此不据其相减给出 Lp 账本，仅作插桩诊断原始值展示。',
    '真实鼠标 page.mouse.click 与历史 eb90fb9 页内 dispatchEvent 差异：实测 pointerUpSyncMs（整个宿主 pointerup 同步段耗时）中位明显大于按钮 click 派发 syncMs，而卡组块 rAF 峰值行 layoutMs 中位仅约 1.3–1.7ms；宿主 pointerup 在 events.js:517 存在 click 后 refreshHover→flushLayout 路径，但本次未聚合可分离同步/rAF 布局占比的数据（且 layoutMs>0 的峰值行按 boot.js:2048 定义 syncLayoutMs 恒为 0），同步布局与 rAF 内布局的具体耗时占比不作定论。',
    '本文件只覆盖 clash-royale 菜单切屏四块子项，不替代 M0b 滚动基线、真实 GL 计数与 DPR=2 等其余硬门。',
  ];
}

function f2(v) {
  return v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(2);
}

export function renderCombinedMarkdown(combined) {
  const [a1, a2] = combined.attempts;
  const lines = [];
  lines.push('# M0b 锁定基线 `c8b2f04` 四块切屏干净窗重测报告（收卷：两次正式窗 `windowValid=false`）');
  lines.push('');
  lines.push('- **最终判定**：**无效窗仅参考（`windowValid=false`）**。两次正式持锁窗（`formal-attempt-1`、`formal-attempt-2`）`windowValid` 均为 `false`；按任务约定连续两次 `windowValid=false` 后**停止重跑、未放宽任何 docs/06 §4.3 硬门**，下列所有性能数字**仅作非正式达标窗参考值，不作为 M0b 硬门通过证据**。');
  lines.push(`- **锁定基线**：typora \`${combined.commit}\`（\`c8b2f04\`，含 #254 backdrop 边缘修复）；游戏 \`clash-royale\` commit \`e75e363eb4ff01a8574707dbf6c0f57016a02f76\`。`);
  lines.push('- **环境与视口**：`390×844`、DPR=`1`、headless Chrome 159（Windows 默认 Chrome 安装路径下的 `chrome.exe`，具体路径见运行环境配置），WebGL renderer `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11)`；AMD Ryzen 7 5800H（16 逻辑核），Windows 电源计划为「平衡」（基准频率 3201MHz），Node `v24.15.0`。');
  lines.push('- **种子与触发**：seed `1592594996`（`audit/docs/06` §2.1 默认 seed，LCG 1664525/1013904223）；真实鼠标 `page.mouse.click` 点击目标按钮中心坐标。');
  lines.push(`- **生成时间**：${combined.generatedAt}。`);
  lines.push('');

  lines.push('## 1. 两次正式窗 `outerMeta` 关键字段与 `windowValid` 判定');
  lines.push('');
  lines.push('| 字段 | Attempt-1（`formal-attempt-1`） | Attempt-2（`formal-attempt-2`） | docs/06 §4.3 要求 |');
  lines.push('|---|---:|---:|---|');
  const mrows = [
    ['windowValid', a1.outerMeta.windowValid, a2.outerMeta.windowValid, 'true'],
    ['windowValidFailedChecks', a1.outerMeta.windowValidFailedChecks.join(', ') || '无', a2.outerMeta.windowValidFailedChecks.join(', ') || '无', '空数组'],
    ['drainTimedOut', a1.outerMeta.drainTimedOut, a2.outerMeta.drainTimedOut, 'false'],
    ['waitForQuietSec', a1.outerMeta.waitForQuietSec, a2.outerMeta.waitForQuietSec, 'epoch 差值'],
    ['slotsBeforeLock / preSlotsBeforeLock', `${a1.outerMeta.slotsBeforeLock} / ${a1.outerMeta.preSlotsBeforeLock}`, `${a2.outerMeta.slotsBeforeLock} / ${a2.outerMeta.preSlotsBeforeLock}`, '0 / 0'],
    ['postSlotsBeforeRelease', a1.outerMeta.postSlotsBeforeRelease, a2.outerMeta.postSlotsBeforeRelease, '0'],
    ['preChromeCount', a1.outerMeta.preChromeCount, a2.outerMeta.preChromeCount, '0'],
    ['postChromeCount', a1.outerMeta.postChromeCount, a2.outerMeta.postChromeCount, '0'],
    ['foreignChromeMax', a1.outerMeta.foreignChromeMax, a2.outerMeta.foreignChromeMax, '0'],
    ['lockCreatedByWrapper', a1.outerMeta.lockCreatedByWrapper, a2.outerMeta.lockCreatedByWrapper, 'true'],
    ['lockHeldThroughout', a1.outerMeta.lockHeldThroughout, a2.outerMeta.lockHeldThroughout, 'true'],
    ['lockMissingDuringRunCount / outerLockMissingCount', `${a1.outerMeta.lockMissingDuringRunCount} / ${a1.outerMeta.outerLockMissingCount}`, `${a2.outerMeta.lockMissingDuringRunCount} / ${a2.outerMeta.outerLockMissingCount}`, '0 / 0'],
    ['lockReleased', a1.outerMeta.lockReleased, a2.outerMeta.lockReleased, 'true（rename 释放）'],
    ['lockExistsAfterRelease', a1.outerMeta.lockExistsAfterRelease, a2.outerMeta.lockExistsAfterRelease, 'false'],
    ['释放后锁文件名', a1.outerMeta.lockReleaseFileName, a2.outerMeta.lockReleaseFileName, 'chrome.lock.released-<ts>'],
    ['scriptExitCode（外层实测）', a1.outerMeta.scriptExitCode, a2.outerMeta.scriptExitCode, '0'],
    ['pageErrorsTotal', a1.outerMeta.pageErrorsTotal, a2.outerMeta.pageErrorsTotal, '0'],
    ['contextsOpenAtEnd / openContextsAfterClose', `${a1.outerMeta.contextsOpenAtEnd} / ${a1.outerMeta.openContextsAfterClose}`, `${a2.outerMeta.contextsOpenAtEnd} / ${a2.outerMeta.openContextsAfterClose}`, '0 / 0'],
    ['contextLeakMax', a1.outerMeta.contextLeakMax, a2.outerMeta.contextLeakMax, '0'],
    ['functionalPass（功能断言与样本数）', a1.outerMeta.functionalPass, a2.outerMeta.functionalPass, 'true'],
    ['maxLoadPctObserved / allLoadsOk', `${a1.outerMeta.maxLoadPctObserved}% / ${a1.outerMeta.allLoadsOk}`, `${a2.outerMeta.maxLoadPctObserved}% / ${a2.outerMeta.allLoadsOk}`, '<60% / true'],
    ['probesPass', a1.outerMeta.probesPass, a2.outerMeta.probesPass, 'true'],
    ['inLockPostOverPreRatio（锁内 post/pre）', a1.outerMeta.inLockPostOverPreRatio, a2.outerMeta.inLockPostOverPreRatio, '∈ [0.75, 1.25]'],
    ['outerPostOverPreCpuRatio（锁外纯 CPU post/pre）', a1.outerMeta.outerPostOverPreCpuRatio, a2.outerMeta.outerPostOverPreCpuRatio, '∈ [0.75, 1.25]'],
    ['postDriftRatio（保守取偏离 1 大者）', a1.outerMeta.postDriftRatio, a2.outerMeta.postDriftRatio, '∈ [0.75, 1.25]'],
  ];
  for (const [k, v1, v2, req] of mrows) lines.push(`| \`${k}\` | \`${v1}\` | \`${v2}\` | ${req} |`);
  lines.push('');

  lines.push('### 1.1 `windowValidChecks` 逐项布尔明细');
  lines.push('');
  const checkKeys = [...new Set([...Object.keys(a1.outerMeta.windowValidChecks || {}), ...Object.keys(a2.outerMeta.windowValidChecks || {})])];
  lines.push('| 检查项 | Attempt-1 | Attempt-2 |');
  lines.push('|---|---|---|');
  for (const k of checkKeys) {
    lines.push(`| \`${k}\` | ${a1.outerMeta.windowValidChecks?.[k]} | ${a2.outerMeta.windowValidChecks?.[k]} |`);
  }
  lines.push('');

  lines.push('### 1.2 pre/post 探针比值明细');
  lines.push('');
  for (const a of [a1, a2]) {
    const om = a.outerMeta;
    lines.push(`- **${om.runTag}**：`);
    lines.push(`  - 锁外 pre-lock 探针（6 指标比值）：\`${JSON.stringify(om.preLock?.ratios || {})}\`，\`maxDeviationPct=${om.preLock?.maxDeviationPct}%\`（锁外预检阈值对齐 ±25%，披露见 §5）。`);
    lines.push(`  - 锁内 preWindow（6 指标比值）：\`${JSON.stringify(om.preWindow?.ratios || {})}\`，\`maxDeviationPct=${om.preWindow?.maxDeviationPct}%\`，\`aggregate18Us=${om.preWindowPrimaryUs}\`（pass=${om.preWindow?.pass}）。`);
    lines.push(`  - 锁内 postWindow（单次、事先冻结不重跑）：\`${JSON.stringify(om.postWindow?.ratios || {})}\`，\`maxDeviationPct=${om.postWindow?.maxDeviationPct}%\`，\`aggregate18Us=${om.postWindowPrimaryUs}\`（pass=${om.postWindow?.pass}）。`);
    lines.push(`  - 锁外纯 Node CPU 固定循环探针：pre=\`${om.outerPreCpuPrimaryMs}ms\`，post=\`${om.outerPostCpuPrimaryMs}ms\`，post/pre=\`${om.outerPostOverPreCpuRatio}\`。`);
  }
  lines.push('');

  lines.push('## 2. 四块切屏参考读数（非正式达标窗参考值，不作为 M0b 硬门通过证据）');
  lines.push('');
  lines.push('### 2.1 Attempt-2 四块读数（`foreignChromeMax=0`、负载门全过、0 样本剔除、功能断言 100% 通过；仅探针/漂移门未过）');
  lines.push('');
  lines.push('#### 全量功能有效样本（Attempt-2）');
  lines.push('');
  for (const [title, field, useRaw] of [
    ['峰值 `frameMs`（median / p50 / p95 / min / max，ms）', 'frameMs', false],
    ['`layoutMs`（未扣 K，ms）', 'layoutMs', false],
    ['`collectMs`（ms）', 'collectMs', false],
    ['`drawMs`（ms）', 'drawMs', false],
    ['`syncMs`（按钮 click dispatch 同步耗时，ms）', 'syncMs', true],
    ['`pointerUpSyncMs`（整个宿主 pointerup 同步耗时，含 click 后 refreshHover→flushLayout，ms）', 'pointerUpSyncMs', true],
    ['`row.t`（点击→观测到峰值帧墙钟，ms）', 'rowT', true],
    ['`wallToSettled`（点击→稳定并 gl.finish，ms）', 'wallToSettled', true],
  ]) {
    lines.push(`- **${title}**`);
    lines.push('');
    lines.push('| 场景 | median | p50 | p95 | min | max | n |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|');
    for (const b of FOUR_BLOCKS) {
      const st = a2.referenceFourBlocks.blocks[b][field];
      lines.push(`| ${FOUR_BLOCK_LABELS[b]} | ${f2(st.median)} | ${f2(st.p50)} | ${f2(st.p95)} | ${f2(st.min)} | ${f2(st.max)} | ${st.n} |`);
    }
    lines.push('');
  }

  lines.push('#### 仅负载检查通过子集（`loadPct < 60%` 且功能断言通过）');
  lines.push('');
  lines.push(`- Attempt-1：全量功能样本 ${a1.referenceFourBlocks.allFunctionalSamplesCount}，负载通过子集 ${a1.referenceFourBlocks.loadPassingSamplesCount}（剔除 2 个 ` + '`loadPct=74.64%`' + ` 样本，且使稳态/负载门 \`allLoadsOk\` 因观测到 maxLoad=74.64% 判 false）；各块负载通过子集 \`n\` 与 \`frameMs\` 中位（p95）：`);
  lines.push('');
  lines.push('| 块 | Attempt-1 负载通过子集 n / frameMs 中位 (p95) | Attempt-2 负载通过子集 n / frameMs 中位 (p95) |');
  lines.push('|---|---|---|');
  for (const b of FOUR_BLOCKS) {
    const s1 = a1.referenceFourBlocks.loadPassingBlocks[b];
    const s2 = a2.referenceFourBlocks.loadPassingBlocks[b];
    lines.push(`| ${FOUR_BLOCK_LABELS[b]} | n=${s1.frameMs.n}，${f2(s1.frameMs.median)}（${f2(s1.frameMs.p95)}）ms | n=${s2.frameMs.n}，${f2(s2.frameMs.median)}（${f2(s2.frameMs.p95)}）ms |`);
  }
  lines.push('');

  lines.push('### 2.2 Attempt-1 全量功能样本核心指标中位（含被 M35 外部 Chrome 干扰时段样本，仅作对照）');
  lines.push('');
  lines.push('| 指标（ms，中位数） | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |');
  lines.push('|---|---:|---:|---:|---:|');
  for (const [label, key] of [
    ['峰值 frameMs', 'frameMs'],
    ['layoutMs（裸跑未扣 K）', 'layoutMs'],
    ['C = collectMs', 'collectMs'],
    ['D = paintMs - collectMs', 'D'],
    ['余量 remainderMs', 'remainderMs'],
    ['drawMs（D 子集）', 'drawMs'],
    ['syncMs（click dispatch）', 'syncMs'],
    ['pointerUpSyncMs（整个 pointerup 同步）', 'pointerUpSyncMs'],
    ['row.t', 'rowT'],
    ['wallToSettled', 'wallToSettled'],
  ]) {
    lines.push(`| ${label} | ${FOUR_BLOCKS.map((b) => f2(a1.referenceFourBlocks.blocks[b][key].median)).join(' | ')} |`);
  }
  lines.push('');

  lines.push('## 3. 与历史 `eb90fb9` 账本（97.5 / 48.6 / 72.0 / 34.2 ms）对比（趋势参考）');
  lines.push('');
  const histF = { 'cold-deck': 97.5, 'cold-battle': 48.6, 'steady-deck': 72.0, 'steady-battle': 34.2 };
  lines.push('| 口径（中位数 ms） | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |');
  lines.push('|---|---:|---:|---:|---:|');
  lines.push(`| 历史 \`eb90fb9\`（\`windowValid=true\`，早于 #254，页内 dispatchEvent） | 97.5 | 48.6 | 72.0 | 34.2 |`);
  lines.push(`| 本次 Attempt-2 裸跑 \`frameMs\`（**无效窗仅参考**） | ${FOUR_BLOCKS.map((b) => f2(a2.referenceFourBlocks.blocks[b].frameMs.median)).join(' | ')} |`);
  lines.push(`| 差值（Attempt-2 - eb90fb9） | ${FOUR_BLOCKS.map((b) => f2(a2.referenceFourBlocks.blocks[b].frameMs.median - histF[b])).join(' | ')} |`);
  lines.push(`| 相对变化 % | ${FOUR_BLOCKS.map((b) => f2(((a2.referenceFourBlocks.blocks[b].frameMs.median - histF[b]) / histF[b]) * 100)).join(' | ')} |`);
  lines.push(`| 本次 Attempt-2 \`row.t\` | ${FOUR_BLOCKS.map((b) => f2(a2.referenceFourBlocks.blocks[b].rowT.median)).join(' | ')} |`);
  lines.push(`| 本次 Attempt-2 \`wallToSettled\` | ${FOUR_BLOCKS.map((b) => f2(a2.referenceFourBlocks.blocks[b].wallToSettled.median)).join(' | ')} |`);
  lines.push('');

  lines.push('## 4. 真实鼠标下裸跑 `layoutMs` 与 `pointerUpSyncMs` 的现象及边界（区分实测事实与未分离归因）');
  lines.push('');
  lines.push('1. 历史 `eb90fb9` 报告使用页内 `btn.dispatchEvent({type:"click"})`（见历史脚本 `phase1-ab-page-hooks.mjs:242`），不经过真实鼠标的 `pointerdown/pointerup` 输入链路；其历史 `syncMs` 中位为 10.9 / 9.3 / 6.0 / 5.7ms（对应 click `dispatchEvent` 同步段）。');
  lines.push('2. 【代码实证·源码路径】本任务按要求用真实鼠标 `page.mouse.click`：宿主 `pointerup` 处理（`compat/src/ui/events.js:494-521`）在 `:498-503` 派发 `pointerup`、满足条件时在 `:506` 派发 `click`，随后在 `:517` 调用 `refreshHover(hit, reuseHit)`；当 `mutationEpoch` 变化或存在 `layoutPending` 时 `reuseHit=false`，会走到 `events.js:340` 的 `flushLayout()`（同步布局宿主注册于 `src/page/boot.js:1866` `compat.setLayoutHost(() => runPendingLayout(false))`）。因此**代码上存在 click 之后、pointerup 返回之前同步调用 `flushLayout` 的路径**。');
  lines.push('3. 【实测观察与未定论部分】实测事实是：Attempt-2 的 `pointerUpSyncMs`（宿主整个 `pointerup` 同步处理耗时）中位为 169.25 / 99.45 / 92.70 / 59.45ms，明显大于按钮 `click` 派发 `syncMs`（13.45 / 11.45 / 9.30 / 7.30ms）；而卡组块 rAF 峰值行 `layoutMs` 中位仅 **1.30–1.70ms**（非 0），说明按 `src/page/boot.js:1998-2005,2041` 的计时定义，峰值行所在的 rAF 帧内确实发生了一次 `layoutDirty` 布局（且 `boot.js:2004` 的 `layouts` 计数器只在此分支自增）。同时，`pointerUpSyncMs` 计时区间整体落在 `t0`（click 派发前）之后、`row.t` 终点（rAF 观测到峰值帧）之前，因此 pointerup 同步段耗时必然计入 `row.t` 与 `wallToSettled`，但不计入峰值行 `frameMs`。**未定论**：具体有多少布局工作（及多少毫秒）落在同步 `pointerup` 的 `flushLayout` 内、多少落在 rAF 峰值行内，本次不作归因定论——已落盘报告未聚合逐样本 `lastFrame.syncLayoutMs` / `layoutWho` 分布；并且按 `src/page/boot.js:2048` `lastFrame.syncLayoutMs = !layoutStart && lastSyncLayout ? lastSyncLayout.ms : 0` 的定义，凡是 `layoutMs>0`（`layoutStart` 非 0）的 rAF 行其 `syncLayoutMs` 恒为 `0`，需要用不依赖该字段的独立计时才能精确分离两段占比。');
  lines.push('4. 互斥分解诚实说明：裸跑不开 `__typoraLayoutTrace` 时 `lastFrame` 无 `kernelMs`（`src/page/boot.js:2041-2052`），`kernelMs` 只在 trace 分支写出（`src/layout/rust-backend.js:1910-1911,2033-2042`）。所以裸跑报告互斥四项 `layoutMs + C(collectMs) + D(paintMs-collectMs) + 余量(frameMs-layoutMs-paintMs) = frameMs`（其中 `layoutMs` 含 K，未把它冒称 `Lp`），`drawMs` 为 `D` 的子集不另加。');
  lines.push('');

  lines.push('## 5. 诚实分析：Attempt-2 在 `foreignChromeMax=0`、锁全程持有时为什么 `postWindow` 仍 `maxDev=51.2%`');
  lines.push('');
  lines.push('1. **判 `false` 的具体代码逻辑（不是口径误伤，绝不粉饰）**：');
  lines.push('   - `probesPass=false` 的直接原因是 `postWindow.pass === false`：`runKernelStepProbe` 把固定 `wasm-41fca03.wasm` 38 帧回放的 6 个指标中位耗时与冻结文件 `throughput-baseline-405bc22.json`（2026-12-20 正常窗 45× 预锁基线）相比，要求每个比值 ∈ `[0.75, 1.25]`（`maxDeviationPct ≤ 25%`）。Attempt-2 的 `postWindow` 6 个比值全部在 **1.459–1.512**（`maxDev=51.2%`），明确超出 ±25%，故 `postWindow.pass=false` → `probesPass=false`、`postWindowProbeWithin25Pct=false`。');
  lines.push('   - 锁内 `post/pre`（`postWindow.primaryUs / preWindow.primaryUs`）= `1.2174`，单独看在 ±25% 内；但协议硬门还要求相对冻结基线的 `postWindow` 本身在 ±25% 内。同时 `outerPostDriftRatio`（释放锁后用纯 Node 整数固定循环测的 post/pre，与 Chrome 和 `kernel_step` 基线文件无关）为 **1.3069（慢 30.7%）**，独立触发 `postDriftWithinThreshold=false`。');
  lines.push('2. **物理原因判定（有证据支持）**：');
  lines.push('   - **非外来 Chrome/进程抢占**：`foreignChromeMax=0`（每次健康检查用 Win32_Process 父子树排除本浏览器进程闭包）、`lockHeldThroughout=true`、`pageErrorsTotal=0`、`maxLoadPctObserved=34.77%`（且最大值出现在开页前采样，非持续满载）、`allLoadsOk=true`。排除 Attempt-1 那种外来负载抬升时段（Attempt-1 外部负载来源见下段 P2-2 时间线更正说明，未完全定因）。');
  lines.push('');
  lines.push('> **Attempt-1 时间线更正与干扰来源说明**：Attempt-1 第 7 对附近观测到开页前 2s 负载采样 >30（`maxLoadPctObserved=74.64%`，2 个冷样本按 `loadPct>=60%` 规则剔除）以及 `postWindow` 6 指标一致变慢 ~48%（`maxDev=50.6%`）。早前转述的「M35 `run-mountir` 干扰区间 19:26:27–19:30」取自其槽位文件 `acquiredAt`（19:26:27.626），而 Attempt-1 的 `postWindow` 运行于本地 **19:26:09.801–19:26:24.715**、`chrome.lock` 于 **19:26:24.716** 释放、`outerPostCpu` 于 19:26:24.717 开始并在 **19:26:25.198** 全部结束——「19:26:27–19:30」整段晚于 Attempt-1 结束，**不作为第 7 对或 `postWindow` 的干扰窗证据**。据 Chief 调度记录，M35 的 `run-mountir.mjs` 进程本身启动于 **19:22:56** 并先等待槽位锁 210s，其在等待期及 19:26:24 之前的具体子进程活动、与当时系统其他负载是否构成对第 7 对及 `postWindow` 的干扰，无法从现有落盘文件（入库 JSON 未含逐样本 `loadSamples` 与逐次 `foreignChecks` 明细）确证，如实记为**外部负载来源未完全定因**。');
  lines.push('   - **锁外预检阈值口径不是根因**：锁外 `preLock` 我们预检阈值取 25%（本次 21.8% 通过建锁），这只决定「能否开始正式窗」，不影响 `postWindow` 的判定；把 preLock 降到 20% 只会更早拒绝建锁，不会把 Attempt-2 的 `postWindow=51.2%` 变成通过。');
  lines.push('   - **基线 `preWindow` 已在高位（紧贴 1.25 上限）**：Attempt-2 `preWindow` 6 指标比值为 `1.193–1.2389`（`aggregate18Us=1.2003`，已比冻结基线慢 20%）。本机电源计划为「平衡」（非高性能），Ryzen 7 5800H 基准频率 3.2GHz、空闲/短时睿频更高：探针基线采集时的睿频水位与正式窗开跑前水位存在约 20% 频率差。');
  lines.push('   - **7.5 分钟持续重载后的热节流 / 共享功耗预算回落**：锁内连续执行 32 次全新 context 加载 3D 场景（Three + WebGL2 + AMD 核显 D3D11）+ 4 块测量 + 2 轮 trace 诊断，持续约 7.5 分钟。笔记本 CPU 与核显共享封装功耗/温度预算，长时 GPU+CPU 混合负载后 CPU 单核睿频回落，单线程突发 `kernel_step` 回放对频率极敏感（6 个指标同步变慢 ~46%，呈整体频率缩放特征而非局部代码抖动）。');
  lines.push('   - **独立旁证**：`postWindow` 跑完、释放 `chrome.lock` 之后，用**纯 Node 整数算术循环**（不跑 wasm、不开 Chrome、无 GPU）测得的 `outerPostCpu` 比锁前 `outerPreCpu` 也慢了 **30.7%**（1.3069）。这把原因锁定为**宿主 CPU 频率/热状态在 7.5 分钟计时窗内发生了真实漂移**，而不是探针程序自身改动、Chrome 泄漏或外来浏览器。按 docs/06 §4.3 协议「一旦超 25% 即判 `windowValid=false`，不得跑完看数据不好临时加跑探针或连跑挑绿」，本报告如实保留 `windowValid=false`，不补跑 post 探针、不改分母基线、不放宽阈值。');
  lines.push('');

  lines.push('## 6. 插桩诊断轮（明确标注「插桩诊断」，不与裸跑混算）');
  lines.push('');
  for (const a of [a1, a2]) {
    const ts = a.traceDiagnosticSummary;
    if (!ts) continue;
    lines.push(`- **${a.outerMeta.runTag} 插桩诊断**（开启 \`__typoraLayoutTrace=[]\`，n=${ts.blocks['cold-deck'].sampleCount}/块，同样来自无效窗）：`);
    lines.push('');
    lines.push('| 指标（插桩诊断中位数 ms） | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |');
    lines.push('|---|---:|---:|---:|---:|');
    for (const [label, key, isEx] of [
      ['峰值 frameMs（插桩）', 'frameMs', false],
      ['layoutMs（插桩峰值行）', 'layoutMs', false],
      ['peakTraceSum.kernelMs（归并值）', 'K', 'trace'],
      ['peakTraceSum.prepMs（归并值）', 'prep', 'trace'],
      ['C = collectMs', 'collectMs', false],
      ['D = paintMs - collectMs', 'D', 'ex'],
      ['syncMs', 'syncMs', false],
      ['row.t', 'rowT', false],
      ['wallToSettled', 'wallToSettled', false],
    ]) {
      const vals = FOUR_BLOCKS.map((b) => {
        const blk = ts.blocks[b];
        if (isEx === 'trace') {
          const v = key === 'K' ? blk.exclusive.K.median : blk.exclusive.prepMsSubsetOfLpApprox.median;
          return f2(v);
        }
        if (isEx === 'ex') return f2(blk.exclusive.D.median);
        return f2(blk[key]?.median);
      });
      lines.push(`| ${label} | ${vals.join(' | ')} |`);
    }
    lines.push('');
  }
  lines.push('> **插桩 Lp 警告**：插桩诊断中若把 `peakTraceSum.kernelMs` 直接从峰值行 `layoutMs` 相减，会得到**负的 `Lp`**（例如 Attempt-2 冷卡组 `layoutMs` 中位与归并 `kernelMs` 不匹配）。原因：`drainTrace` 把两次 rAF tick 之间产生的**所有** trace（包括 click 后 pointerup 尾部同步 `flushLayout`、以及未更新 `lastFrame` 的局部布局调用）归到下一行，与「该行峰值 `layoutMs`」并非同一布局调用集合。因此本报告**不给出插桩 `Lp` 账本结论**，只如实披露归并 `kernelMs/prepMs` 原始参考值与该归并偏差，正式 `frameMs/syncMs/row.t/wallToSettled` 仍以不开 trace 的裸跑为准。');
  lines.push('');

  lines.push('## 7. 构建产物 SHA-256 与只读基线核验');
  lines.push('');
  const bv1 = a1.buildVerification || {};
  const bv2 = a2.buildVerification || {};
  lines.push('| 项 | Attempt-1 | Attempt-2 |');
  lines.push('|---|---|---|');
  for (const [label, key] of [
    ['typora-runtime.js sha256', ['files', 'runtime', 'sha256']],
    ['typora-compat.js sha256', ['files', 'compat', 'sha256']],
    ['typora-boot.js sha256', ['files', 'boot', 'sha256']],
    ['layout_kernel.wasm sha256', ['files', 'copiedWasm', 'sha256']],
    ['compiled.json sha256', ['files', 'compiled', 'sha256']],
    ['game.iife.js sha256', ['files', 'gameBundle', 'sha256']],
  ]) {
    const get = (o) => key.reduce((acc, k) => acc?.[k], o);
    lines.push(`| ${label} | \`${get(bv1) || '—'}\` | \`${get(bv2) || '—'}\` |`);
  }
  lines.push(`| 构建新鲜度 mtime 通过 / 标记通过 / bundle 模式 / wasm 与基线完全一致 | ${bv1.freshMtimePass} / ${bv1.markerPass} / ${bv1.bootUsesBundle} / ${bv1.copiedWasmMatchesBaselineWasm} | ${bv2.freshMtimePass} / ${bv2.markerPass} / ${bv2.bootUsesBundle} / ${bv2.copiedWasmMatchesBaselineWasm} |`);
  lines.push('');
  lines.push(`期望 wasm sha256（\`audit/typora-baseline.json\`）：\`28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526\`。`);
  const afterA2 = a2.fullOuterMeta?.baselineIntegrityAfter || null;
  lines.push(`两次运行前后只读核验：\`typora-wt-audit\` HEAD 均为 \`c8b2f0486828f30492b4a9345bcd1f486a4a868e\`、\`git status --porcelain\` 为空、wasm sha256 匹配；Attempt-2 运行后复核 \`commitMatch=${afterA2?.commitMatch}\`、\`gitStatusClean=${afterA2?.gitStatusClean}\`、\`wasmSha256Match=${afterA2?.wasmSha256Match}\`。构建输出均在 worktree 内临时目录（\`audit/out/baseline-runs/*/build/...\`），内存快照伺服核对 sha，从未写入 \`games/*\` 或 \`typora-wt-audit\`。`);
  lines.push('');

  lines.push('## 8. 测量方法与样本规则');
  lines.push('');
  lines.push('- 步骤 1：用 `typora-wt-audit/tools/build-game.mjs` 构建到 worktree 临时目录，参数 `clash-royale --src <主仓>/games/clash-royale/site --out <临时目录> --viewport 390x844 --wasm ./layout_kernel.wasm`，并在构建后把基线 `layout_kernel.wasm` 原字节复制到临时目录。esbuild 同时打出 `typora-runtime.js` 与 `typora-compat.js`（`bootUsesBundle=true`），核对 mtime、标记字符串（`u_uvClamp`、`__typoraEnableScrollLayerOffsetCache`、compat 开关属性）与 sha256。**所有构建在锁外完成**，锁内 runner 只读并按锁外 manifest 复核 sha256 一致后用内存快照 HTTP 服务（仅 `127.0.0.1`）下发。');
  lines.push('- 步骤 2：外层 wrapper 严格排空（`.team/chrome.lock` 不存在、`.team/slots` 活跃非 released `.lock`=0、PowerShell `Get-Process chrome` 计数=0，连续 2 轮间隔 5s 确认，最长等 20min；另有建锁前 pre-lock 探针检查）后用 `fs.openSync(lockPath, "wx")` 原子建 `.team/chrome.lock`（含 `pid`、128bit `token`、`quiet:1`）。全程不另占普通 slot。`finally` 中先关闭全部 context、关闭 browser 并轮询至 `postChromeCount=0`（最多 15s），在仍持锁下跑完 postWindow 探针，核对锁文件 `pid+token` 匹配后用 `fs.renameSync` 改名为 `chrome.lock.released-<ts>`，验证 `chrome.lock` 已不存在后写 `outerMeta.json`。禁止 `Remove-Item` 删锁，绝不触碰外来锁。');
  lines.push('- 步骤 3：');
  lines.push('  - 冷首切卡组：新 context 新页加载，`#screen-title` 可见且 `#loading` 隐藏后静置 1200ms，点 `[data-action="play"]`（标题页「开始对战」，`main.ts:747` `case "play": openDeck()`）→ `#screen-deck`。');
  lines.push('  - 冷首切对战：在同一冷页上，在 `measureOneClick(cold-deck)` 返回（其内部已等待 `isWindowDone`，即窗口达到 `settled` 后继续 `postSettleHoldMs=120ms` 收集窗才结束，外加 `waitForFunction` 与 `collectWindowResult` 的通信往返）之后固定 `page.waitForTimeout(1200)` 再点击 `#start-battle`（卡组页「开始对战」，`main.ts:833` listener → `startBattle()`）→ `#screen-battle`（若从全新标题页直接点 `#start-battle` 会因父屏隐藏而点不到）。历史脚本 `phase1-ab-rebench.mjs` 测量窗口自身的停稳规则与事件派发方式（页内 `dispatchEvent`）与本采集器不同，因此从点击冷卡组到点击冷对战的实际间隔与历史并不完全相同，不能称「与历史完全一致」。');
  lines.push('  - 回标题导航（稳态循环用）：真实鼠标点 `#pause-btn`（`main.ts:847`）→ `#quit-battle-btn`（`main.ts:488,850` `quitBattleToMenu()`）→ `#screen-title`（`clickNavAndWait` 内部 `postSettleHoldMs=60ms`）。');
  lines.push('  - 稳态回切卡组 / 稳态切对战（`runner.mjs:385-412`）：每个稳态 context 先执行一轮预热导航（冷卡组 → 等 1000ms → 冷对战 → 等 1000ms → `quitToTitle` → 等 700ms），随后进入 `c=0..steadyCycles-1` 循环：先测稳卡组，返回后等 1000ms 再测稳对战，再 `waitForTimeout(800)`；若还有下一循环（`c < steadyCycles-1`），执行 `quitToTitle` → 等 700ms 后进入下一轮稳卡组（最后一轮 `c=steadyCycles-1` 测完稳对战后不立即回标题，等待外层关闭 context）。');
  lines.push('  - 样本与交错：冷块 A/B 两组按 ABBA/BAAB 超块交错（各 8 个独立 context，每块 16 样本）；稳块 8 对 ABBA/AB 交替、每页 2 循环（每块 32 样本，满足冷 ≥8、稳 ≥16）；任意时刻只开 1 个 context，测完即 `ctx.close()`。');
  lines.push('  - 指标与 `wallToSettled`：t0 为目标按钮 `click` 同步派发前 `performance.now()`；`syncMs` 为按钮 `click` `dispatchEvent` 同步耗时；`row.t` 为 rAF 探针观测到 `lastFrame` 引用更新且为窗内 `frameMs` 最大行的时刻减 t0；`wallToSettled` 终点为 ① 目标屏业务断言为真（`deck` 可见且 `#deck-slots` 子节点 ≥8，`battle` 可见且 `#hand` 子节点 ≥4）② 连续 ≥4 个 rAF 满足 `stats.layouts` 增量=0、该帧 `layoutMs==0` 且 `runBuilds==0`（无新增 layout 与纹理/run 重烘）③ 调用一次 `gl.finish()` 后记录 `performance.now()-t0`。');
  lines.push('  - 样本剔除规则（事先冻结）：只剔除 `assertOk!==true`、`targetVisibleEnd!==true`、`peak.frameMs` 非有限或 `loadPct>=60%` 的样本，绝不按快慢挑样本；同时 `windowValid` 还要求 `maxLoadPctObserved<60%`。');
  lines.push('');

  lines.push('## 9. 未覆盖与复现说明');
  lines.push('');
  lines.push('- 本任务仅完成 `clash-royale` 菜单切屏四块重测；M0b 其余硬门（滚动基线、DPR=2、真实 GL draw/program/fbo 计数、系统字体指纹抽样）不在本 mission 范围内，未执行。');
  lines.push('- 复现工具位于 `audit/tools/bench-baseline/`（`wrapper.mjs` 正式锁 wrapper、`runner.mjs` 内层采集、`build-and-serve.mjs` 新鲜构建与 sha 核验、`probe.mjs` 探针、`stats.mjs`/`aggregate.mjs`/`lock-lib.mjs` 纯逻辑、`make-report.mjs` 单窗报告、`build-summary-report.mjs` 两轮收卷汇总）。');
  lines.push('- 纯 Node 单测：`cd audit && npm test`（见汇报实测通过数）。');
  lines.push('');
  return lines.join('\n');
}

export function generateAllSummaryArtifacts({ attempt1Dir, attempt2Dir, outDir }) {
  const readRun = (dir) => ({
    outerMeta: readJson(path.join(dir, 'outerMeta.json')),
    fullReport: readJson(path.join(dir, 'c8b2f04-four-blocks.json')),
    runnerResult: readJson(path.join(dir, 'runner-result.json')),
  });
  const attempt1 = readRun(attempt1Dir);
  const attempt2 = readRun(attempt2Dir);
  const combined = buildCombinedReport({ attempt1, attempt2 });
  fs.mkdirSync(outDir, { recursive: true });
  writeJsonAtomic(path.join(outDir, 'c8b2f04-four-blocks.json'), combined);
  writeJsonAtomic(path.join(outDir, 'outerMeta-attempt-1.json'), attempt1.outerMeta);
  writeJsonAtomic(path.join(outDir, 'outerMeta-attempt-2.json'), attempt2.outerMeta);
  const md = renderCombinedMarkdown(combined);
  fs.writeFileSync(path.join(outDir, 'BASELINE-CLEAN-WINDOW-REPORT.md'), md, 'utf8');
  fs.writeFileSync(path.join(outDir, 'C8B2F04-BASELINE-REPORT.md'), md, 'utf8');
  return combined;
}

export function rebuildFromCommittedReport({ existingJsonPath, outDir }) {
  const committed = readJson(existingJsonPath);
  const combined = {
    ...committed,
    caveats: buildCaveats(),
    attempts: committed.attempts,
    referenceFourBlocks: committed.referenceFourBlocks,
    comparisonVsEb90fb9: committed.comparisonVsEb90fb9,
    summary: committed.summary,
  };
  fs.mkdirSync(outDir, { recursive: true });
  writeJsonAtomic(path.join(outDir, 'c8b2f04-four-blocks.json'), combined);
  const md = renderCombinedMarkdown(combined);
  fs.writeFileSync(path.join(outDir, 'BASELINE-CLEAN-WINDOW-REPORT.md'), md, 'utf8');
  fs.writeFileSync(path.join(outDir, 'C8B2F04-BASELINE-REPORT.md'), md, 'utf8');
  return combined;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const get = (flag, def = '') => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : def;
  };
  const auditRoot = path.resolve(HERE, '..', '..');
  const outDir = get('--out-dir', path.join(auditRoot, 'reports', 'baseline'));
  if (args.includes('--from-committed')) {
    const c = rebuildFromCommittedReport({
      existingJsonPath: get('--from-committed'),
      outDir,
    });
    process.stdout.write(JSON.stringify({ rebuiltFromCommitted: true, windowValid: c.windowValid, summary: c.summary }, null, 2) + '\n');
  } else {
    const c = generateAllSummaryArtifacts({
      attempt1Dir: get('--attempt1-dir', path.join(auditRoot, 'out', 'baseline-runs', 'attempt-1-formal')),
      attempt2Dir: get('--attempt2-dir', path.join(auditRoot, 'out', 'baseline-runs', 'attempt-2-formal')),
      outDir,
    });
    process.stdout.write(JSON.stringify({ windowValid: c.windowValid, summary: c.summary }, null, 2) + '\n');
  }
}
