// M2 dual-run comparison & report assembly (pure functions only).
// Takes the three raw traces per game returned by the remote worker and
// produces the honest per-game verdict: native determinism (pass1 vs
// pass2), bridge-guard agreement with the native oracle, per-step
// mismatch excerpts, and pageErrors totals per arm.
//
// Verdict integrity rules (M265 review round 1):
//   - The bridge arm only counts as a bridge measurement when the
//     installer actually ran: bridgeStats present, no installError and
//     worker-reported bridgeArmOk not false. A missing install forces
//     bridgeMatchesNative=false (never native-vs-native self-agreement).
//   - flowError participates in both verdicts: a flowError mismatch
//     breaks determinism/agreement even when every step snapshot matches.
//   - firstStepDiff honors ignoreRects: with ignoreRects=true a match
//     has firstDivergentStep=null (the report must never say
//     "一致=是" while listing a divergent step).
//   - The Markdown report discloses failed steps (names), bridge
//     install status/stats, the ignoreRects caliber, and consoleErrors.

import { normalizeTrace, compareTraces, compareStepSnapshots } from './trace-normalize.mjs';
import { bridgeArmVerdict } from './bridge-verdict.mjs';
import { LIVE_PROBE_FIELDS, unionLiveProbeFields, getGameIgnoredDomRegions, ignoredDomRegionsMap } from './trajectories.mjs';

export function pageErrorCount(trace) {
  return trace && Array.isArray(trace.pageErrors) ? trace.pageErrors.length : 0;
}

export function consoleErrorCount(trace) {
  return trace && Array.isArray(trace.consoleErrors) ? trace.consoleErrors.length : 0;
}

export function liveFieldNames(liveProbeFields = LIVE_PROBE_FIELDS) {
  const names = [];
  for (const [probe, fields] of Object.entries(liveProbeFields || {})) {
    for (const f of fields || []) names.push(`${probe}.${f}`);
  }
  return names;
}

// An arm counts as measured only when it actually produced steps: the
// remote worker's fault-isolation placeholder (steps: [], flowError)
// or any flowError means the arm crashed / never ran its trajectory,
// so its pageErrors: [] is "unknown", never a measured zero (P2-1).
function armIsMissing(result, armKey, armCount) {
  return !!result?.flowErrors?.[armKey] || (typeof armCount === 'number' && armCount === 0);
}

// Page-error sweep summary across arms/games (M281): pure rollup of
// the per-arm counts already carried by each game result. Honest by
// construction: a game is `missing` unknown state when its trace is
// absent (g.error) OR any arm crashed / produced no steps — so a
// fault-isolation placeholder can never report a false-green sweep.
// Missing games are flagged on perGame[].missing (no separate
// missingGames key is returned).
export function summarizePageErrors(gameResults) {
  const perGame = (gameResults || []).map((g) => {
    const missingNative = armIsMissing(g, 'native', g.summaries?.native?.steps);
    const missingNativeAgain = armIsMissing(g, 'nativeAgain', g.summaries?.nativeAgain?.steps);
    const missingBridge = armIsMissing(g, 'bridge', g.summaries?.bridge?.steps);
    return {
      gameId: g.gameId,
      native: g.pageErrors?.native ?? null,
      nativeAgain: g.pageErrors?.nativeAgain ?? null,
      bridge: g.pageErrors?.bridge ?? null,
      total: (g.pageErrors?.native || 0) + (g.pageErrors?.nativeAgain || 0) + (g.pageErrors?.bridge || 0),
      missing: !!g.error || missingNative || missingNativeAgain || missingBridge,
      missingArms: [
        ...(missingNative ? ['native'] : []),
        ...(missingNativeAgain ? ['native-again'] : []),
        ...(missingBridge ? ['bridge-guard'] : []),
      ],
    };
  });
  const withErrors = perGame.filter((g) => g.total > 0).map((g) => g.gameId);
  return {
    games: perGame.length,
    gamesWithPageErrors: withErrors,
    totalPageErrors: perGame.reduce((acc, g) => acc + g.total, 0),
    perGame,
    allZero: perGame.length > 0 && perGame.every((g) => g.total === 0 && !g.missing),
  };
}

export function stepFailureCount(trace) {
  const steps = trace && Array.isArray(trace.steps) ? trace.steps : [];
  return steps.filter((s) => s && s.ok === false).length;
}

export function failedStepNames(trace) {
  const steps = trace && Array.isArray(trace.steps) ? trace.steps : [];
  const names = [];
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i];
    if (s && s.ok === false) names.push(s.name ? String(s.name) : `#${i}`);
  }
  return names;
}

// Derive the bridge install state for one raw bridge trace. Prefers the
// worker's own verdict fields (installStatus/bridgeArmOk/installError
// stamped at arm end); falls back to re-deriving from bridgeStats so
// traces captured before the worker stamped installStatus still gate
// correctly (round-1 raw traces: bridgeStats=null -> missing-stats).
export function bridgeInstallState(trace) {
  if (!trace || typeof trace !== 'object') {
    return { status: 'missing-trace', ok: false, installError: 'bridge trace missing', bridgeStats: null };
  }
  const readback = {
    installError: trace.installError != null ? trace.installError : null,
    bridgeStats: trace.bridgeStats != null ? trace.bridgeStats : null,
  };
  const verdict = bridgeArmVerdict('bridge-guard', readback);
  let status = verdict.installStatus;
  let ok = verdict.ok;
  if (typeof trace.installStatus === 'string' && trace.installStatus) status = trace.installStatus;
  if (trace.bridgeArmOk === false) ok = false;
  if (status === 'installed' && !ok) status = 'armed-but-invalid';
  return { status, ok, installError: verdict.installError, bridgeStats: verdict.bridgeStats };
}

function summarizeTrace(trace) {
  const t = normalizeTrace(trace, { liveProbeFields: LIVE_PROBE_FIELDS });
  return {
    gameId: t.gameId,
    arm: t.arm,
    steps: t.steps.length,
    failedSteps: t.steps.filter((s) => !s.ok).length,
    failedStepNames: failedStepNames(trace),
    pageErrors: pageErrorCount(trace),
    consoleErrors: consoleErrorCount(trace),
  };
}

export function firstStepDiff(nativeTrace, bridgeTrace, opts = {}) {
  const ignoreRects = opts.ignoreRects === true;
  const liveProbeFields = opts.liveProbeFields || LIVE_PROBE_FIELDS;
  const ignoredDomRegions = Array.isArray(opts.ignoredDomRegions) ? opts.ignoredDomRegions : [];
  const n = normalizeTrace(nativeTrace, { liveProbeFields, ignoredDomRegions });
  const b = normalizeTrace(bridgeTrace, { liveProbeFields, ignoredDomRegions });
  if ((n.flowError || null) !== (b.flowError || null)) {
    return {
      stepIndex: -1,
      stepName: '(flowError)',
      diffs: [{ path: '$.flowError', expected: n.flowError, actual: b.flowError }],
      nativeOk: n.flowError == null,
      bridgeOk: b.flowError == null,
    };
  }
  const len = Math.max(n.steps.length, b.steps.length);
  for (let i = 0; i < len; i += 1) {
    const cmp = compareStepSnapshots(n.steps[i]?.snapshot, b.steps[i]?.snapshot, { maxDiffs: 8, ignoreRects, liveProbeFields, ignoredDomRegions });
    const okDiffers = (n.steps[i]?.ok !== b.steps[i]?.ok);
    if (!cmp.matched || okDiffers) {
      return {
        stepIndex: i,
        stepName: n.steps[i]?.name || b.steps[i]?.name || '',
        diffs: cmp.diffs,
        nativeOk: n.steps[i]?.ok !== false,
        bridgeOk: b.steps[i]?.ok !== false,
      };
    }
  }
  return null;
}

export function compareGameTraces({ gameId, native, nativeAgain, bridge, ignoreRects = false, liveProbeFields = LIVE_PROBE_FIELDS, ignoredDomRegions }) {
  // M310: per-game declared known-random DOM regions (empty for every
  // game except random-dice's demo floater pool); an explicit array
  // (including []) is honored verbatim.
  const regions = ignoredDomRegions !== undefined ? ignoredDomRegions : getGameIgnoredDomRegions(gameId);
  const determinism = compareTraces(native, nativeAgain, { caseId: gameId, maxDiffs: 16, ignoreRects, liveProbeFields, ignoredDomRegions: regions });
  const agreement = compareTraces(native, bridge, { caseId: gameId, maxDiffs: 16, ignoreRects, liveProbeFields, ignoredDomRegions: regions });
  const nFlow = native?.flowError ? String(native.flowError) : null;
  const naFlow = nativeAgain?.flowError ? String(nativeAgain.flowError) : null;
  const bFlow = bridge?.flowError ? String(bridge.flowError) : null;
  const flowDeterministic = nFlow === naFlow;
  const flowAgreeing = nFlow === bFlow;
  const install = bridgeInstallState(bridge);
  const nativeDeterministic = determinism.matched && flowDeterministic;
  const bridgeMatchesNative = agreement.matched && flowAgreeing && install.ok === true;
  const firstDiff = bridgeMatchesNative ? null : firstStepDiff(native, bridge, { ignoreRects, liveProbeFields, ignoredDomRegions: regions });
  const firstNativeDiff = nativeDeterministic ? null : firstStepDiff(native, nativeAgain, { ignoreRects, liveProbeFields, ignoredDomRegions: regions });
  return {
    gameId,
    nativeDeterministic,
    bridgeMatchesNative,
    ignoredDomRegions: regions,
    determinismDiffs: determinism.diffs,
    agreementDiffs: agreement.diffs,
    flowDeterministic,
    flowAgreeing,
    firstDivergentStep: firstDiff,
    firstNativeDivergentStep: firstNativeDiff,
    summaries: {
      native: summarizeTrace(native),
      nativeAgain: summarizeTrace(nativeAgain),
      bridge: summarizeTrace(bridge),
    },
    failedSteps: {
      native: failedStepNames(native),
      nativeAgain: failedStepNames(nativeAgain),
      bridge: failedStepNames(bridge),
    },
    pageErrors: {
      native: pageErrorCount(native),
      nativeAgain: pageErrorCount(nativeAgain),
      bridge: pageErrorCount(bridge),
    },
    consoleErrors: {
      native: consoleErrorCount(native),
      nativeAgain: consoleErrorCount(nativeAgain),
      bridge: consoleErrorCount(bridge),
    },
    flowErrors: {
      native: nFlow,
      nativeAgain: naFlow,
      bridge: bFlow,
    },
    bridgeInstall: install,
    bridgeStats: bridge?.bridgeStats || null,
  };
}

export function buildDualRunReport({ rawTraces, environment, games, ignoreRects = false, generatedAt, liveProbeFields }) {
  // Default caliber: union of the swept games' own declarations
  // (per-game, timer-text only). An explicit map — including {} to
  // disable the caliber — is honored verbatim.
  const effectiveLiveFields = liveProbeFields !== undefined ? liveProbeFields : unionLiveProbeFields(games);
  // M310: per-game known-random DOM regions (only random-dice's demo
  // floater pool); declared in trajectories.mjs, applied per game in
  // normalization, disclosed in the report. Never widens live fields
  // or geometry caliber.
  const ignoredRegions = ignoredDomRegionsMap(games);
  const byKey = new Map();
  for (const t of rawTraces || []) byKey.set(`${t.gameId}::${t.arm}`, t);
  const gameResults = [];
  for (const gameId of games) {
    const native = byKey.get(`${gameId}::native`);
    const nativeAgain = byKey.get(`${gameId}::native-again`);
    const bridge = byKey.get(`${gameId}::bridge-guard`);
    if (!native || !bridge) {
      gameResults.push({
        gameId,
        nativeDeterministic: false,
        bridgeMatchesNative: false,
        ignoredDomRegions: ignoredRegions[gameId] || [],
        error: `missing trace(s): native=${!!native} nativeAgain=${!!nativeAgain} bridge=${!!bridge}`,
        pageErrors: {},
        consoleErrors: {},
        failedSteps: {},
        summaries: {
          native: native ? summarizeTrace(native) : { steps: 0 },
          nativeAgain: nativeAgain ? summarizeTrace(nativeAgain) : { steps: 0 },
          bridge: bridge ? summarizeTrace(bridge) : { steps: 0 },
        },
        flowErrors: {
          native: native?.flowError || null,
          nativeAgain: nativeAgain?.flowError || null,
          bridge: bridge?.flowError || null,
        },
        bridgeInstall: bridgeInstallState(bridge),
        bridgeStats: bridge?.bridgeStats || null,
        firstDivergentStep: null,
        firstNativeDivergentStep: null,
      });
      continue;
    }
    gameResults.push(compareGameTraces({
      gameId, native, nativeAgain, bridge, ignoreRects,
      liveProbeFields: effectiveLiveFields,
      ignoredDomRegions: ignoredRegions[gameId] || [],
    }));
  }
  const totalSteps = gameResults.reduce((acc, g) => acc + (g.summaries?.native?.steps || 0), 0);
  const matchedGames = gameResults.filter((g) => g.bridgeMatchesNative).length;
  const deterministicGames = gameResults.filter((g) => g.nativeDeterministic).length;
  const bridgePageErrors = gameResults.reduce((acc, g) => acc + (g.pageErrors?.bridge || 0), 0);
  const pageErrorSummary = summarizePageErrors(gameResults);
  const installedGames = gameResults.filter((g) => g.bridgeInstall?.ok === true).length;
  return {
    schemaVersion: 'm2-dom-p0/1',
    mission: 'M265',
    generatedAt: generatedAt || new Date().toISOString(),
    graphNote: '同源码、同一声明式交互轨迹在原生 Chromium DOM（Oracle）与 audit 桥守卫拦截臂（value-guards/dataset/classList/innerHTML 拦截 + 原生 DOM 终写回）双跑；native 第二遍为确定性自证。事件派发仍走宿主原生（组件级事件语义由 tools/dom-p0-verify 146 例覆盖）。非正式计时窗，不测量 frameMs。',
    ignoreRects,
    ignoreLiveFields: !!(effectiveLiveFields && Object.keys(effectiveLiveFields).length),
    liveFieldNames: liveFieldNames(effectiveLiveFields),
    ignoredDomRegions: ignoredRegions,
    ignoredDomRegionNames: Object.keys(ignoredRegions).flatMap((id) => ignoredRegions[id].map((r) => `${id} ${r.selector}`)),
    pageErrorSummary,
    environment: environment || {},
    stats: {
      games: gameResults.length,
      totalSteps,
      nativeDeterministicGames: deterministicGames,
      bridgeMatchedGames: matchedGames,
      bridgeInstalledGames: installedGames,
      bridgePageErrorsTotal: bridgePageErrors,
      totalPageErrors: pageErrorSummary.totalPageErrors,
      allPageErrorsZero: pageErrorSummary.allZero,
      allBridgeMatched: gameResults.every((g) => g.bridgeMatchesNative === true),
      allNativeDeterministic: gameResults.every((g) => g.nativeDeterministic === true),
      allBridgeInstalled: gameResults.every((g) => g.bridgeInstall?.ok === true),
      ignoredDomRegionsGames: Object.keys(ignoredRegions).length,
    },
    gameResults,
  };
}

function mdCell(v) {
  return String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 300);
}

function renderFirstDiff(lines, label, d) {
  if (!d) return;
  lines.push(`- ${label}：#${d.stepIndex} ${mdCell(d.stepName)}（native ok=${d.nativeOk}, bridge ok=${d.bridgeOk}）`);
  for (const diff of (d.diffs || []).slice(0, 8)) {
    lines.push(`  - ${mdCell(diff.path)}: ${mdCell(JSON.stringify(diff.expected))} != ${mdCell(JSON.stringify(diff.actual))}`);
  }
}

export function renderMarkdownReport(report) {
  const lines = [];
  lines.push('# M2 真游戏 Chrome 双跑 P0 参考采集报告（M265）');
  lines.push('');
  lines.push(`- 生成时间：${report.generatedAt}`);
  lines.push(`- 口径：\`${report.schemaVersion}\`；ignoreRects=${report.ignoreRects === true ? 'true（几何不纳入比对）' : 'false（严格含几何）'}；ignoreLiveFields=${report.ignoreLiveFields === true ? `true（墙钟字段不纳入比对：${(report.liveFieldNames || []).join(', ')}；原始值保留在 trace 的 live 区）` : 'false'}`);
  const regionNames = report.ignoredDomRegionNames || [];
  lines.push(regionNames.length
    ? `- 已知随机 DOM 区域局部忽略（按游戏显式声明；只忽略所列节点的子子树且不纳入比对，节点本身/其余 DOM/probes 照常比对；原始值保留在 raw trace；不扩大全局 live 字段、不改几何口径）：${regionNames.join('、')}`
    : '- 已知随机 DOM 区域局部忽略：无');
  lines.push(`- 说明：${report.graphNote}`);
  lines.push(`- 环境：${mdCell(JSON.stringify(report.environment))}`);
  lines.push('');
  lines.push('## 总览');
  lines.push('');
  lines.push('| 游戏 | 步数 | native 确定性 | 桥臂与 native 一致 | 桥已安装 | native pageErrors | 桥臂 pageErrors | native consoleErrors | 桥臂 consoleErrors |');
  lines.push('|---|---:|---|---|---|---:|---:|---:|---:|');
  for (const g of report.gameResults) {
    const inst = g.bridgeInstall?.status || '-';
    lines.push(`| ${mdCell(g.gameId)} | ${g.summaries?.native?.steps ?? '-'} | ${g.nativeDeterministic ? '是' : '否'} | ${g.bridgeMatchesNative ? '是' : '否'} | ${mdCell(inst)} | ${g.pageErrors?.native ?? '-'} | ${g.pageErrors?.bridge ?? '-'} | ${g.consoleErrors?.native ?? '-'} | ${g.consoleErrors?.bridge ?? '-'} |`);
  }
  lines.push('');
  lines.push(`- 桥臂全游戏一致：**${report.stats.allBridgeMatched ? '是' : '否'}**（${report.stats.bridgeMatchedGames}/${report.stats.games} 款）`);
  lines.push(`- native 双遍确定：**${report.stats.allNativeDeterministic ? '是' : '否'}**（${report.stats.nativeDeterministicGames}/${report.stats.games} 款）`);
  lines.push(`- 桥守卫已安装：**${report.stats.allBridgeInstalled ? '是' : '否'}**（${report.stats.bridgeInstalledGames}/${report.stats.games} 款；未安装的桥臂不计一致）`);
  lines.push(`- 桥臂 pageErrors 合计：${report.stats.bridgePageErrorsTotal}`);
  lines.push(`- 全部臂 pageErrors 合计：${report.stats.totalPageErrors ?? '-'}（pageerror=0 巡检：${report.stats.allPageErrorsZero ? '是（全部游戏全臂 0）' : '否（见各游戏行）'}）`);
  lines.push('');
  for (const g of report.gameResults) {
    lines.push(`## ${g.gameId}`);
    lines.push('');
    if (g.error) lines.push(`- 错误：${mdCell(g.error)}`);
    const failed = g.failedSteps || {};
    const failedParts = [
      failed.native?.length ? `native: ${failed.native.join(', ')}` : '',
      failed.nativeAgain?.length ? `native-again: ${failed.nativeAgain.join(', ')}` : '',
      failed.bridge?.length ? `bridge-guard: ${failed.bridge.join(', ')}` : '',
    ].filter(Boolean);
    const flowFailed = Object.entries(g.flowErrors || {}).filter(([, v]) => v).map(([k]) => k);
    const missingArms = report.pageErrorSummary?.perGame?.find((p) => p.gameId === g.gameId)?.missingArms;
    if (failedParts.length) {
      lines.push(`- 失败步骤（ok=false）：${mdCell(failedParts.join('；'))}`);
    } else if (g.error) {
      lines.push(`- 失败步骤：无记录（游戏错误：${mdCell(g.error)}）。`);
    } else if (flowFailed.length || (missingArms && missingArms.length)) {
      lines.push(`- 崩溃占位：${[flowFailed.length ? `flowError: ${flowFailed.join(', ')}` : '', missingArms?.length ? `missingArms: ${missingArms.join(', ')}` : ''].filter(Boolean).join('；')}（无已执行步骤记录，不计 ok=true）。`);
    } else if (g.summaries?.native) {
      lines.push('- 失败步骤：无（全臂 ok=true）。');
    }
    lines.push(`- consoleErrors：native=${g.consoleErrors?.native ?? '-'}，native-again=${g.consoleErrors?.nativeAgain ?? '-'}，bridge-guard=${g.consoleErrors?.bridge ?? '-'}`);
    if (Array.isArray(g.ignoredDomRegions) && g.ignoredDomRegions.length) {
      for (const r of g.ignoredDomRegions) {
        lines.push(`- 已知随机 DOM 区域局部忽略：${mdCell(g.gameId)} ${mdCell(r.selector)}（scope=${mdCell(r.scope || 'child-subtree')}，label=${mdCell(r.label || '-')}）：${mdCell(r.reason || '')}`);
      }
    }
    if (g.flowErrors?.native) lines.push(`- native flowError：${mdCell(g.flowErrors.native)}`);
    if (g.flowErrors?.bridge) lines.push(`- bridge flowError：${mdCell(g.flowErrors.bridge)}`);
    const inst = g.bridgeInstall;
    if (inst) {
      lines.push(`- 桥安装状态：status=${mdCell(inst.status)} ok=${inst.ok === true}${inst.installError ? ` installError=${mdCell(inst.installError)}` : ''}`);
    }
    lines.push(`- pageErrors：native=${g.pageErrors?.native ?? '-'}，native-again=${g.pageErrors?.nativeAgain ?? '-'}，bridge-guard=${g.pageErrors?.bridge ?? '-'}`);
    if (g.bridgeStats) {
      lines.push(`- 桥统计：${mdCell(JSON.stringify(g.bridgeStats))}`);
    } else if (inst && inst.ok !== true) {
      lines.push('- 桥统计：无（未安装/未回读，该臂不计一致）。');
    }
    renderFirstDiff(lines, 'native 确定性首个分歧步骤', g.firstNativeDivergentStep);
    if (g.firstDivergentStep) {
      renderFirstDiff(lines, '首个桥臂分歧步骤', g.firstDivergentStep);
    } else if (g.bridgeMatchesNative) {
      lines.push(`- 全部步骤快照与 native 一致${report.ignoreRects === true ? '（ignoreRects 口径）' : ''}。`);
    }
    lines.push('');
  }
  lines.push('> 证据分层：远端同窗双跑实测（同源码同轨迹）。比较项为可观察状态（屏幕可见性、计数、文本、dataset/属性、checked/disabled、几何；ignoreRects=true 时几何不纳入；ignoreLiveFields=true 时按游戏声明的墙钟计时文本字段（boxhead hudState.timeText、clash battleState.timerText；zombiesText 仍参与比对）移入 trace 的 live 区报告、不纳入比对，原始值不删除）；按游戏显式声明的已知随机 DOM 区域（M310，见上「已知随机 DOM 区域局部忽略」行）仅将其子子树排除在比对之外，原始值同样保留在 raw trace；pageErrors/consoleErrors 为 Playwright 通道计数，崩溃/无步骤臂记为 missing 未知、不计 0；桥臂一致仅在桥守卫确已安装（installStatus=installed 且 bridgeStats 非空）时成立。非正式计时窗，不作 frameMs/性能门证据。');
  lines.push('');
  return lines.join('\n');
}
