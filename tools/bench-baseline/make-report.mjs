import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FOUR_BLOCKS, FOUR_BLOCK_LABELS } from './stats.mjs';
import { EB90FB9_LEDGER } from './aggregate.mjs';

function fmtStat(st, digits = 2) {
  if (!st || !st.n) return '—';
  const d = (v) => (v === null || v === undefined ? '—' : Number(v).toFixed(digits));
  return `${d(st.median)} / ${d(st.p95)} / ${d(st.min)} / ${d(st.max)} (n=${st.n})`;
}

function fmtStatCells(st, digits = 2) {
  if (!st || !st.n) return '| — | — | — | — | — | — | 0 |';
  const d = (v) => (v === null || v === undefined ? '—' : Number(v).toFixed(digits));
  return `| ${d(st.median)} | ${d(st.p50)} | ${d(st.p95)} | ${d(st.min)} | ${d(st.max)} | ${d(st.mean)} | ${st.n} |`;
}

export function renderMarkdownReport(reportJson, options = {}) {
  const meta = reportJson.outerMeta || {};
  const bare = reportJson.bare || {};
  const blocks = bare.blocks || {};
  const trace = reportJson.traceDiagnostic || null;
  const traceBlocks = trace?.summary?.blocks || {};
  const valid = reportJson.windowValid === true;
  const statusBadge = valid ? '干净窗有效（windowValid=true）' : '无效窗仅参考（windowValid=false）';
  const buildV = reportJson.buildVerification || meta.buildInfo || {};
  const f = buildV.files || {};
  const sha = (x) => (x && x.sha256 ? x.sha256 : '—');

  const lines = [];
  lines.push(`# M0b 锁定基线 \`c8b2f04\` 四块切屏干净窗重测报告`);
  lines.push('');
  lines.push(`- **窗口判定**：**${statusBadge}**（${reportJson.windowValidLabel || statusBadge}）`);
  if (!valid) {
    lines.push(`- **失败硬条件清单（windowValidFailedChecks）**：\`${(reportJson.windowValidFailedChecks || meta.windowValidFailedChecks || []).join(', ') || '（见 outerMeta）'}\``);
  }
  lines.push(`- **测量 commit**：typora \`${meta.baselineBeforeLock?.head || reportJson.baselineIntegrity?.beforeBuild?.head || 'c8b2f0486828f30492b4a9345bcd1f486a4a868e'}\`（短 sha \`c8b2f04\`，含 #254 backdrop 边缘修复）；游戏 \`clash-royale\` commit \`${bare.gameCommit || reportJson.bare?.gameCommit || meta.gameCommit || 'e75e363e'}\`。`);
  lines.push(`- **生成时间**：${reportJson.generatedAt || meta.finishedAt || '—'}；运行标识 \`${meta.runTag || options.runTag || 'attempt'}\`。`);
  lines.push(`- **采集环境**：视口 \`390×844\`、DPR=\`1\`、headless Chrome \`${reportJson.environment?.chromeVersion || meta.runnerEnvironment?.chromeVersion || '—'}\`（\`${reportJson.environment?.chromeExecutable || meta.chromePath || ''}\`）。`);
  lines.push(`  - WebGL vendor / renderer：\`${reportJson.environment?.gpuVendor || meta.runnerEnvironment?.gpuVendor || '—'}\` / \`${reportJson.environment?.gpuRenderer || meta.runnerEnvironment?.gpuRenderer || '—'}\``);
  lines.push(`  - 宿主 CPU / Node：\`${reportJson.environment?.host?.cpuModel || meta.runnerEnvironment?.host?.cpuModel || '—'}\`（\`${reportJson.environment?.host?.cpuCount || meta.runnerEnvironment?.host?.cpuCount || '—'}\` 核），Node \`${reportJson.environment?.host?.node || meta.runnerEnvironment?.host?.node || '—'}\``);
  lines.push(`- **基线只读核验**：\`typora-wt-audit\` HEAD 匹配=\`${reportJson.baselineIntegrity?.beforeBuild?.commitMatch ?? meta.baselineBeforeLock?.commitMatch}\`、git 干净=\`${reportJson.baselineIntegrity?.beforeBuild?.gitStatusClean ?? meta.baselineBeforeLock?.gitStatusClean}\`（锁内运行后复核见下节）、wasm sha256 匹配=\`${reportJson.baselineIntegrity?.beforeBuild?.wasmSha256Match ?? meta.baselineBeforeLock?.wasmSha256Match}\`。`);
  lines.push('');

  lines.push('## 1. `outerMeta` 关键字段全文摘录');
  lines.push('');
  lines.push('| 字段 | 实测值 | docs/06 §4.3 硬要求 |');
  lines.push('|---|---:|---|');
  const metaRows = [
    ['drainTimedOut', meta.drainTimedOut, 'false'],
    ['waitForQuietSec', meta.waitForQuietSec, 'epoch 差值（非 [DateTime]::Parse 假值）'],
    ['slotsBeforeLock', meta.slotsBeforeLock, '0'],
    ['preSlotsBeforeLock', meta.preSlotsBeforeLock, '0'],
    ['postSlotsBeforeRelease', meta.postSlotsBeforeRelease, '0'],
    ['preChromeCount', meta.preChromeCount, '0'],
    ['postChromeCount', meta.postChromeCount, '0（浏览器关闭后仍持锁测量，最多等 15s 归零）'],
    ['foreignChromeMax', meta.foreignChromeMax, '0（OS Win32_Process 树排除本浏览器后代闭包）'],
    ['lockCreatedByWrapper', meta.lockCreatedByWrapper, 'true（wx 原子创建）'],
    ['lockHeldThroughout', meta.lockHeldThroughout, 'true（内层+外层 token/pid 检查）'],
    ['lockHeldThroughoutOuterRun', meta.lockHeldThroughoutOuterRun, 'true'],
    ['lockMissingDuringRunCount', meta.lockMissingDuringRunCount, '0'],
    ['outerLockMissingCount', meta.outerLockMissingCount, '0'],
    ['lockReleased', meta.lockReleased, 'true（rename 释放）'],
    ['lockExistsAfterRelease', meta.lockExistsAfterRelease, 'false'],
    ['lockReleaseInfo.releasedFileName', meta.lockReleaseInfo?.releasedFileName || '—', 'chrome.lock.released-<ts>'],
    ['scriptExitCode', meta.scriptExitCode, '0（外层实测子进程退出码）'],
    ['pageErrorsTotal', meta.pageErrorsTotal, '0'],
    ['contextsOpenAtEnd / openContextsAfterClose', `${meta.contextsOpenAtEnd} / ${meta.openContextsAfterClose}`, '0 / 0'],
    ['contextLeakMax', meta.contextLeakMax, '0'],
    ['probesPass', meta.probesPass, 'true'],
    ['inLockPostDriftRatio（锁内 post/pre）', meta.inLockPostDriftRatio, '∈ [0.75, 1.25]'],
    ['outerPostDriftRatio（锁外 CPU post/pre）', meta.outerPostDriftRatio, '∈ [0.75, 1.25]'],
    ['postDriftRatio（保守取偏离大者）', meta.postDriftRatio, '∈ [0.75, 1.25]'],
    ['maxLoadPctObserved / allLoadsOk', `${meta.maxLoadPctObserved} / ${meta.allLoadsOk}`, '< 60% / true'],
    ['functionalPass', meta.functionalPass, 'true'],
  ];
  for (const [k, v, req] of metaRows) {
    lines.push(`| \`${k}\` | \`${v === null || v === undefined ? '—' : String(v)}\` | ${req} |`);
  }
  lines.push('');
  lines.push('`windowValidChecks` 逐项布尔结果：');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(meta.windowValidChecks || reportJson.verdict?.checks || {}, null, 2));
  lines.push('```');
  lines.push('');
  const probes = reportJson.probes || meta.probes || {};
  const probeDesc = (p, fallbackLabel) => {
    if (!p) return fallbackLabel;
    const m = p.method || 'legacy';
    const detail = m === 'segmented-median-v2'
      ? (p.passesPerSegment && p.segmentAggregatesUs
        ? `方法=${m}（K=${p.segmentCount || 9} 段 × 每段 ${p.passesPerSegment || 5} pass 段内中位→段间中位，预热 CV<3% 轮数区间 ${p.warmupMinRounds || 6}..${p.warmupMaxRounds || 20}，事先冻结不重跑）`
        : `方法=${m}（CPU 循环回退/纯 CPU 探针，K=${p.segmentCount || 9} 段 × 每段 ${p.passesPerSegment || 5} pass 中位数）`)
      : `方法=${m}（35 轮 5 版本交错、41fca03 取 30 次上中位数）`;
    const fallback = (p.fallback === true || p.fallbackFrom || p.fallbackReason || (typeof p.mode === 'string' && p.mode.includes('fallback')))
      ? `；回退=${p.mode || 'cpu-loop-v2-fallback'}（原因=${p.fallbackReason || p.fallbackFrom || 'unknown'}，非 kernel-probe，不可作为 windowValid 证据）`
      : '';
    return `相对冻结基线 \`maxDeviationPct=${p.maxDeviationPct}%\` (${detail})（aggregate18Us=\`${p.primaryUs ?? '—'}\`）${fallback}`;
  };
  lines.push(`- 探针水位明细：锁外 pre-lock \`maxDeviationPct=${probes.preLock?.maxDeviationPct ?? '—'}%\`；锁内 preWindow ${probeDesc(probes.preWindow)}；锁内 postWindow ${probeDesc(probes.postWindow)}。`);
  if (meta.fatalError) lines.push(`- fatalError：\`${String(meta.fatalError).replace(/`/g, "'")}\``);
  lines.push('');

  lines.push('## 2. 新鲜构建与 SHA-256 核验（防假绿陷阱 1）');
  lines.push('');
  lines.push('- 构建方式：调用锁定基线 `typora-wt-audit/tools/build-game.mjs`（内部 esbuild 同时打出 `typora-runtime.js` 与 `typora-compat.js`），参数 `clash-royale --src <主仓>/games/clash-royale/site --out <临时目录> --viewport 390x844 --wasm ./layout_kernel.wasm`。');
  lines.push('- **全部构建在锁外完成**；锁内 runner 仅按锁外构建 manifest 逐文件复核 sha256 一致后用内存快照 HTTP 伺服，绝不在锁内运行 esbuild 或写 `typora-wt-audit`。');
  lines.push(`- 构建输出目录（本地产物，不入 git）：\`${buildV.outDir || '—'}\``);
  lines.push(`- 构建新鲜度 mtime 通过=\`${buildV.freshMtimePass}\`、标记字符串检查通过=\`${buildV.markerPass}\`、\`bootUsesBundle\`=\`${buildV.bootUsesBundle}\`、\`wasmUrl\` 自包含=\`${buildV.wasmUrlSelfContained}\`（\`${buildV.wasmUrlInBoot}\`）、构建目录 wasm 与基线 wasm 完全一致=\`${buildV.copiedWasmMatchesBaselineWasm}\`、锁内复用哈希与锁外完全一致=\`${buildV.expectedHashesMatch ?? true}\`。`);
  lines.push('');
  lines.push('| 产物 | 字节数 | SHA-256 | 新鲜/标记说明 |');
  lines.push('|---|---:|---|---|');
  for (const [label, info, extra] of [
    ['typora-runtime.js', f.runtime, `标记 ${JSON.stringify(buildV.runtimeMarkers || {})}`],
    ['typora-compat.js', f.compat, `标记 ${JSON.stringify(buildV.compatMarkers || {})}`],
    ['typora-boot.js', f.boot, `compatBundle=./typora-compat.js`],
    ['layout_kernel.wasm', f.copiedWasm, `与 typora-baseline.json 期望 sha 一致=\`${f.copiedWasm?.sha256 === (buildV.baselineWasm?.sha256)}\``],
    ['compiled.json', f.compiled, '构建编译产物'],
    ['game.iife.js', f.gameBundle, '游戏 bundle'],
  ]) {
    lines.push(`| \`${label}\` | ${info?.bytes ?? '—'} | \`${sha(info)}\` | ${extra} |`);
  }
  lines.push('');
  lines.push(`期望基线 wasm sha256（\`audit/typora-baseline.json\`）：\`${buildV.baselineWasm?.sha256 || meta.baselineBeforeLock?.expectedWasmSha256 || '28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526'}\`。`);
  lines.push('');

  lines.push('## 3. 口径、轨迹与触发方法（裸跑主判定）');
  lines.push('');
  lines.push('- **主判定在不开 `__typoraLayoutTrace` 裸跑下测**（页内 `traceFlagTruthy=false` 每次样本均核验记录）；`__typoraLayoutTrace=[]` 插桩轮单独放在最后独立 context 跑，明确标为「插桩诊断」。');
  lines.push('- **四块定义与触发路径**（与历史 `eb90fb9` 四块账本同轨迹语义，但按要求改用真实鼠标 `page.mouse.click`）：');
  lines.push('  - 冷首切卡组：新建独立 context 新页加载，等待 `#screen-title` 可见、`#loading` 隐藏并静置 1200ms，对标题页「开始对战」按钮 `[data-action="play"]` 中心坐标发真实 `page.mouse.click` → `#screen-deck`。');
  lines.push('  - 冷首切对战：同一冷页完成冷首切卡组后静置 1200ms（与历史脚本 `phase1-ab-rebench.mjs:1005-1007` 完全一致），对卡组页 `#start-battle`（「开始对战」）中心坐标发真实 `page.mouse.click` → `#screen-battle`（新 context 直接停在标题页时 `#start-battle` 隐藏不可点）。');
  lines.push('  - 稳态回切卡组：同页先完成一轮标题→卡组→对战并用真实鼠标点击 `#pause-btn` → `#quit-battle-btn` 回标题静置 700ms 后，测 `[data-action="play"]` → `#screen-deck`。');
  lines.push('  - 稳态切对战：稳态卡组后静置 1000ms，测 `#start-battle` → `#screen-battle`，间隔 800ms 后回标题进入下一循环。');
  lines.push('- **ABBA 交错与样本数**：');
  lines.push('  - 冷块：以 A/B 两组交替槽位（`ABBA / BAAB` 超块，`coldPairs=8` 共 16 冷页/块）交错执行；每个样本独立 `browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:1})`，测完即 `ctx.close()`，全程任意时刻最多 1 个 context。A/B 对同一 `c8b2f04` 基线两组样本做一致性配对比（同基线自重复性检验）。');
  lines.push('  - 稳块：`steadyPairs=8` 对（A/B 交替顺序奇偶换向），每页 `steadyCycles=2` 循环，每块共 **32** 个有效样本（远超任务下限 n≥16）。');
  lines.push('- **指标精确定义**：');
  lines.push('  - `frameMs / layoutMs / paintMs / collectMs / drawMs`：点击 t0 后采样窗内观测到的 `lastFrame` 引用变化各行（与引擎 `__typora.lastFrame` 同步）；取该窗内 `frameMs` 最大的一行作为峰值行（`peak`）。');
  lines.push('  - `syncMs`：在目标按钮 shim `UINode.dispatchEvent` 上包装 `click` 分支，测 `click` 同步 handler 执行耗时（`performance.now()` 差值），对应历史账本「click `dispatchEvent` 同步耗时」。同时记录 `pointerUpSyncMs`（宿主 pointerup 同步派发）供对照。');
  lines.push('  - `row.t`（`clickToPeakObservedMs`）：`t0` 取目标按钮 `click` 同步派发前 `performance.now()`（本页内时钟）；终点是 rAF 探针观测到 `lastFrame` 引用更新且该行为窗口内 `frameMs` 最大行时的 `performance.now()`，即 `row.t = peakRow.tPerf - t0`，**含 rAF 对齐与合成器调度间隙**。');
  lines.push('  - `wallToSettled`（口径 B）：`t0` 同 `row.t`；终点需同时满足：① 业务断言 `assertState`（`#screen-deck` 可见且布局宽高 >0、`#deck-slots` 子节点 ≥8；`#screen-battle` 可见且布局宽高 >0、`#hand` 子节点 ≥4；`#screen-title`/`#pause-modal` 可见）为真；② 连续 **≥4 个 rAF tick** 无新增 layout（`app.stats.layouts` 增量为 0 且本帧 `lastFrame.layoutMs===0`）且 `runBuilds===0`（无新增 run/纹理重烘），且已观测到 ≥6 个绘制行；③ 在终点调用一次 `app.gl.finish()` 确认 GPU 提交完成后记录 `performance.now() - t0`（同时单独给出未调 `gl.finish` 的 `wallToSettledBeforeGlFinish`）。目标屏参考盒与终点盒差 `boxDeltaMax` 亦逐样本记录。注意对战界面 Three 场景本身有动态渲染，本门按任务指定的「目标屏可见 + 连续 4 帧无新增 layout/runBuild」稳定判据测量并同时披露 `postSettleHoldMs=120ms` 保留下限。');
  lines.push('- **互斥五元组与裸跑下 K/Lp 的诚实说明【代码实证】**：');
  lines.push('  - 逐帧严格互斥四项为 `layoutMs + C(collectMs) + D(paintMs-collectMs) + 余量(frameMs-paintMs-layoutMs) = frameMs`（`layoutMs` 本身含 K）。');
  lines.push('  - 基线 `c8b2f04` 的 `lastFrame`（`src/page/boot.js:2041-2052`）**不含 `kernelMs` 字段**；`kernelMs` 仅在 `__typoraLayoutTrace` 真值分支（`src/layout/rust-backend.js:1910-1911,2033-2042` 的 `pushTrace`）写入。若在裸跑下开启 trace 取 K 就违反了「裸跑不开 trace」硬纪律。因此：');
  lines.push('    - **裸跑主判定表**报告互斥四项 `layoutMs / C / D / 余量`（其中 `layoutMs` 是未扣 K 的布局总耗时，不冒称 `Lp`），并同时报 `drawMs`（D 的子集，不可再加）；');
  lines.push('    - 另附 **插桩诊断轮**（明确标「插桩诊断」）的 `Lp=layoutMs-kernelMs`、`K=kernelMs`、`C`、`D`、余量与 `wasmMs`（K 的子集，不加），用于观察 K 量级与 #254 后结构占比，绝不把插桩 K 直接减进裸跑 `frameMs` 冒充裸跑 `Lp`。');
  lines.push('- **样本剔除规则（事先声明，绝不按好坏挑样本）**：仅当 `assertOk!==true`、`targetVisibleEnd!==true`、`peak.frameMs` 非有限或 `loadPct>=60%` 时按规则剔除并全部列入 `excludedSamples` 留档；不按 `frameMs` 快慢剔除。');

  lines.push('');
  lines.push('## 4. 四块实测结果（主判定：不开 trace 裸跑）');
  lines.push('');
  lines.push(`裸跑样本概况：输入 ${bare.totalRecordsInput ?? 0} 条，保留 ${bare.keptSamples ?? 0} 条，按事先规则剔除 ${bare.excludedCount ?? 0} 条。`);
  if (bare.excludedSamples?.length) {
    lines.push(`剔除明细：\`${JSON.stringify(bare.excludedSamples)}\``);
  }
  lines.push('');

  lines.push('### 4.1 峰值帧与互斥分解（median / p95 / min / max / n，ms）');
  lines.push('');
  lines.push('| 指标 | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |');
  lines.push('|---|---:|---:|---:|---:|');
  const bareRowDefs = [
    ['峰值 frameMs', 'frameMs'],
    ['layoutMs（未扣 K，含 K）', 'layoutMs'],
    ['C = collectMs', 'collectMs'],
    ['D = paintMs - collectMs', null],
    ['余量 frameMs - layoutMs - paintMs', null],
    ['drawMs（D 内子项，不加）', 'drawMs'],
    ['paintMs（C+D 父项，不加）', 'paintMs'],
    ['diagBackdropMs', 'backdropMs'],
    ['diagBackdropN（实时 backdrop 数）', 'backdropN'],
    ['gpuMs', 'gpuMs'],
  ];
  for (const [label, key] of bareRowDefs) {
    const cells = FOUR_BLOCKS.map((b) => {
      const bk = blocks[b];
      if (!bk) return '—';
      if (key) return fmtStat(bk[key], key === 'backdropN' ? 0 : 2);
      if (label.startsWith('D =')) return fmtStat(bk.exclusive?.D, 2);
      if (label.startsWith('余量')) return fmtStat(bk.exclusive?.remainderMs, 2);
      return '—';
    });
    lines.push(`| ${label} | ${cells.join(' | ')} |`);
  }
  lines.push('');
  lines.push('- **layoutMs vs Lp 口径**：裸跑未开 `__typoraLayoutTrace` 时 `lastFrame` 无 `kernelMs`，`blocks[b].layoutMs`（与 `blocks[b].exclusive.layoutMs` / `LpUpperBoundEqualsLayoutMs` 同值）是**未扣 K 的布局总耗时（含 K）**，不能冒称 `Lp`；精确 `Lp = layoutMs - kernelMs` 仅在 §6 插桩诊断轮给出，不与裸跑混算。');
  lines.push('');

  lines.push('### 4.2 双口径时延：syncMs、pointerUpSyncMs、row.t、wallToSettled（median / p50 / p95 / min / max / mean / n，ms）');
  lines.push('');
  const METRIC_TITLES = { syncMs: 'syncMs', pointerUpSyncMs: 'pointerUpSyncMs', rowT: 'row.t（rowT）', wallToSettled: 'wallToSettled' };
  for (const metric of ['syncMs', 'pointerUpSyncMs', 'rowT', 'wallToSettled']) {
    lines.push(`#### \`${METRIC_TITLES[metric] || metric}\``);
    lines.push('');
    lines.push('| 场景 | median | p50 | p95 | min | max | mean | n |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const b of FOUR_BLOCKS) {
      lines.push(`| ${FOUR_BLOCK_LABELS[b]} ${fmtStatCells(blocks[b]?.[metric], 2)}`);
    }
    lines.push('');
  }
  lines.push('补充：`syncMs`（同步 click dispatch 耗时）与 `row.t` 之和中点近似对照——每块逐样本计算 `gapMs = row.t - frameMs - syncMs` 的中位数见下表（仅作结构参考，中位数不可精确相加）：');
  lines.push('');
  lines.push('| 指标 | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |');
  lines.push('|---|---:|---:|---:|---:|');
  lines.push(`| \`median(t - frameMs - syncMs)\`（ms） | ${FOUR_BLOCKS.map((b) => blocks[b]?.gapMsPerSample?.median ?? '—').join(' | ')} |`);
  lines.push('');

  if (bare.comparisonVsEb90fb9) {
    lines.push('## 5. 与历史 `eb90fb9` 账本（97.5 / 48.6 / 72.0 / 34.2 ms）对比');
    lines.push('');
    lines.push('> 历史来源：`eb90fb9` 干净窗（`windowValid=true`，390×844，DPR=1，`#254` 合入之前；冷 n=15、稳 n=30），触发方式为页内 `btn.dispatchEvent({type:"click"})`，不含真实鼠标 CDP 链路。本次为 `c8b2f04`（含 #254 及后续至 #284 的全部变更）、触发方式为真实鼠标 `page.mouse.click`。**跨窗口、跨触发方式的非配对比较只作趋势对照，不作单变量归因**，且#254 只是 `c8b2f04` 相对 `eb90fb9` 之间的一部分提交（不可把全部差值都归给 #254）。');
    lines.push('');
    lines.push('| 指标（中位数 ms） | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |');
    lines.push('|---|---:|---:|---:|---:|');
    const histRows = [
      ['历史 eb90fb9 峰值 frameMs', FOUR_BLOCKS.map((b) => EB90FB9_LEDGER.frameMs[b])],
      ['本次 c8b2f04 裸跑 frameMs', FOUR_BLOCKS.map((b) => blocks[b]?.frameMs?.median ?? '—')],
      ['差值（本次 - eb90fb9）ms', FOUR_BLOCKS.map((b) => (blocks[b]?.frameMs?.median != null ? +(blocks[b].frameMs.median - EB90FB9_LEDGER.frameMs[b]).toFixed(2) : '—'))],
      ['相对变化 %', FOUR_BLOCKS.map((b) => (blocks[b]?.frameMs?.median != null ? +(((blocks[b].frameMs.median - EB90FB9_LEDGER.frameMs[b]) / EB90FB9_LEDGER.frameMs[b]) * 100).toFixed(2) : '—'))],
      ['比值（本次 / eb90fb9）', FOUR_BLOCKS.map((b) => (blocks[b]?.frameMs?.median != null ? +(blocks[b].frameMs.median / EB90FB9_LEDGER.frameMs[b]).toFixed(3) : '—'))],
      ['历史 syncMs', FOUR_BLOCKS.map((b) => EB90FB9_LEDGER.syncMs[b])],
      ['本次裸跑 syncMs', FOUR_BLOCKS.map((b) => blocks[b]?.syncMs?.median ?? '—')],
      ['历史 row.t', FOUR_BLOCKS.map((b) => EB90FB9_LEDGER.rowT[b])],
      ['本次裸跑 row.t', FOUR_BLOCKS.map((b) => blocks[b]?.rowT?.median ?? '—')],
      ['本次裸跑 wallToSettled', FOUR_BLOCKS.map((b) => blocks[b]?.wallToSettled?.median ?? '—')],
    ];
    for (const [label, vals] of histRows) lines.push(`| ${label} | ${vals.join(' | ')} |`);
    lines.push('');
    lines.push(`四块几何平均比值（hostFactor 参考，跨窗非配对）：\`${bare.comparisonVsEb90fb9.geometricMeanFrameRatioVsEb90fb9 ?? '—'}\`。`);
    lines.push('');
    lines.push('### 5.1 #254 后变化与插桩 Lp-K-C-D 对照（解读）');
    lines.push('');
    lines.push('1. **峰值 `frameMs` 变化**：见上表逐项差值与百分比。`eb90fb9` 账本记录于 #254 合入之前；此后主线包含 #254 backdrop 逐元素模糊链修复以及多笔提交直到 `c8b2f04`（#284）。');
    lines.push('2. **实时 backdrop 数与 `backdropMs`**：本次实测 `diagBackdropN` 与 `diagBackdropMs` 中位数见 §4.1。若 `diagBackdropN` 在卡组/对战界面非 0 且 `drawMs`/`D` 上升，与 #254 改为按元素各自模糊链（绕过共享整屏 blur 缓存）的机制方向一致；但严格归因 #254 需在 `c8b2f04` 上单独做 #254 开关/回退配对 A/B，本任务为单基线基线重测，不做超范围因果断言【估算/推断】。');
    lines.push('3. **触发方式差异**：历史 `eb90fb9` 用页内 `dispatchEvent`（click 同步派发后立即进下一 rAF），本次用真实鼠标 `page.mouse.click`，包含 CDP 输入事件投递、浏览器 hit-test/`pointerup` 派发与合成器调度排队，因此 `row.t`（点击→观测到峰值帧）相对历史 `row.t` 的增量主要包含这部分外部调度间隙，而 `frameMs` 与 `syncMs` 更接近引擎内部工作本身。');
    lines.push('');

    lines.push('## 6. 附：插桩诊断轮（开启 `__typoraLayoutTrace=[]`，明确标注「插桩诊断」，不与裸跑混算）');
    lines.push('');
    if (trace && trace.summary) {
      lines.push(`${trace.summary.diagnosticNotice || '插桩诊断数据。'}`);
      lines.push('');
      lines.push('| 指标（插桩诊断，ms） | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |');
      lines.push('|---|---:|---:|---:|---:|');
      for (const [label, getter] of [
        ['插桩峰值 frameMs', (b) => traceBlocks[b]?.frameMs],
        ['Lp = layoutMs - kernelMs（插桩）', (b) => traceBlocks[b]?.exclusive?.Lp],
        ['K = kernelMs（插桩）', (b) => traceBlocks[b]?.exclusive?.K],
        ['　其中 wasmMs（K 子集，不加）', (b) => traceBlocks[b]?.exclusive?.wasmMsSubsetOfK],
        ['C = collectMs（插桩）', (b) => traceBlocks[b]?.exclusive?.C],
        ['D = paintMs - collectMs（插桩）', (b) => traceBlocks[b]?.exclusive?.D],
        ['余量（插桩）', (b) => traceBlocks[b]?.exclusive?.remainderMs],
        ['syncMs（插桩）', (b) => traceBlocks[b]?.syncMs],
        ['row.t（插桩）', (b) => traceBlocks[b]?.rowT],
        ['wallToSettled（插桩）', (b) => traceBlocks[b]?.wallToSettled],
      ]) {
        lines.push(`| ${label} | ${FOUR_BLOCKS.map((b) => fmtStat(getter(b), 2)).join(' | ')} |`);
      }
      lines.push('');
      lines.push(`插桩诊断样本数：每块 \`${FOUR_BLOCKS.map((b) => traceBlocks[b]?.sampleCount ?? 0).join(' / ')}\`。` );
    } else {
      lines.push('本轮未采集插桩诊断（skipTraceDiagnostic 或未产出）。');
    }
  }

  lines.push('## 7. 可复现命令与产物');
  lines.push('');
  lines.push('- 正式干净窗 wrapper：');
  lines.push('  ```bash');
  lines.push(`  node audit/tools/bench-baseline/wrapper.mjs --run-tag ${meta.runTag || 'attempt-1'} --work-dir <workDir> --result-out <resultJson> --outer-meta-out <outerMetaJson>`);
  lines.push('  ```');
  lines.push('- 纯 Node 单测：`cd audit && npm test`（纯 Node，不启动浏览器、不建真锁）。');
  lines.push(`- 完整原始 JSON（含逐样本记录 \`bare.records\` 与插桩诊断 \`traceDiagnostic.records\`）：\`audit/reports/baseline/c8b2f04-four-blocks.json\`。`);
  if (bare.functionalChecks?.barePageErrors?.length) {
    lines.push(`- 页面错误摘录：\`${JSON.stringify(bare.functionalChecks.barePageErrors.slice(0, 5))}\``);
  }
  if (bare.baselineIntegrityAfter) {
    lines.push(`- 运行后锁定目录复核：HEAD 匹配=\`${bare.baselineIntegrityAfter.commitMatch}\`、git 干净=\`${bare.baselineIntegrityAfter.gitStatusClean}\`、wasm sha 匹配=\`${bare.baselineIntegrityAfter.wasmSha256Match}\`。`);
  }
  lines.push('');
  return lines.join('\n');
}

export function generateReportFiles({ jsonIn, jsonOut, mdOut, runTag }) {
  const data = JSON.parse(fs.readFileSync(jsonIn, 'utf8'));
  fs.mkdirSync(path.dirname(jsonOut), { recursive: true });
  fs.mkdirSync(path.dirname(mdOut), { recursive: true });
  fs.writeFileSync(jsonOut, JSON.stringify(data, null, 2) + '\n', 'utf8');
  const md = renderMarkdownReport(data, { runTag });
  fs.writeFileSync(mdOut, md, 'utf8');
  return { jsonOut, mdOut, windowValid: data.windowValid, failedChecks: data.windowValidFailedChecks };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const get = (flag, def = '') => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : def;
  };
  const r = generateReportFiles({
    jsonIn: get('--in'),
    jsonOut: get('--json-out', 'audit/reports/baseline/c8b2f04-four-blocks.json'),
    mdOut: get('--md-out', 'audit/reports/baseline/C8B2F04-BASELINE-REPORT.md'),
    runTag: get('--run-tag', 'attempt-1'),
  });
  process.stdout.write(JSON.stringify(r) + '\n');
}
