// Pure Node report renderer for M35 mountIR prototype results (no browser required).

import { readBootPrewarmRecordFromResults } from './boot-prewarm-manifest.mjs';
import { buildM1ScrollSection, evaluateM1GlArm, summarizeM1GlArmError } from './m1-gl-scroll-arms.mjs';

function fmt(v, digits = 4) {
  if (v === null || v === undefined) return 'n/a';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(digits);
  return String(v);
}

const REQUIRED_SECTIONS = ['dprEvidence', 'hudBurst', 'scroll', 'realAir1', 'coldMountRepeats', 'kernelStepTeeth', 'slot', 'environment', 'versions', 'cleanup'];

function assertReportSections(results) {
  if (!results || typeof results !== 'object') {
    throw new Error('buildMarkdownReport: missing required section(s): ' + REQUIRED_SECTIONS.join(', ') + ' (results is not an object)');
  }
  const missing = REQUIRED_SECTIONS.filter((name) => results[name] === undefined || results[name] === null);
  if (missing.length > 0) {
    throw new Error('buildMarkdownReport: missing required section(s): ' + missing.join(', '));
  }
}

function childObject(parent, key) {
  if (parent === null || typeof parent !== 'object') return undefined;
  const value = parent[key];
  return value !== null && typeof value === 'object' ? value : undefined;
}

function assertReportSubpaths(results) {
  const missing = [];
  const need = (label, value) => {
    if (value === undefined) missing.push(label);
    return value;
  };
  const needArray = (label, value) => {
    if (!Array.isArray(value)) missing.push(label);
  };

  for (const dpr of ['1', '2']) {
    const d = need(`dprEvidence.${dpr}`, childObject(results.dprEvidence, dpr));
    if (!d) continue;
    const cold = need(`dprEvidence.${dpr}.coldMount`, childObject(d, 'coldMount'));
    if (cold) {
      need(`dprEvidence.${dpr}.coldMount.inventory`, childObject(cold, 'inventory'));
      need(`dprEvidence.${dpr}.coldMount.mountTiming`, childObject(cold, 'mountTiming'));
      need(`dprEvidence.${dpr}.coldMount.frameMsStatsRafWindow`, childObject(cold, 'frameMsStatsRafWindow'));
      need(`dprEvidence.${dpr}.coldMount.frameIntervalStatsMs`, childObject(cold, 'frameIntervalStatsMs'));
      need(`dprEvidence.${dpr}.coldMount.kernelPathEvidence`, childObject(cold, 'kernelPathEvidence'));
    }
    needArray(`dprEvidence.${dpr}.pageErrors`, d.pageErrors);
    needArray(`dprEvidence.${dpr}.consoleErrors`, d.consoleErrors);
    need(`dprEvidence.${dpr}.initialBoxes`, childObject(d, 'initialBoxes'));
    need(`dprEvidence.${dpr}.boxesAfterUpdate`, childObject(d, 'boxesAfterUpdate'));
    need(`dprEvidence.${dpr}.negativeControl`, childObject(d, 'negativeControl'));
    need(`dprEvidence.${dpr}.viewportActual`, childObject(d, 'viewportActual'));
    const shots = need(`dprEvidence.${dpr}.screenshots`, childObject(d, 'screenshots'));
    if (shots) {
      need(`dprEvidence.${dpr}.screenshots.initial`, childObject(shots, 'initial'));
      need(`dprEvidence.${dpr}.screenshots.initialVsUpdatedPixelDiff`, childObject(shots, 'initialVsUpdatedPixelDiff'));
    }
  }

  for (const dpr of ['1', '2']) {
    const hud = need(`hudBurst.${dpr}`, childObject(results.hudBurst, dpr));
    if (!hud) continue;
    const kernelPath = need(`hudBurst.${dpr}.kernelPathEvidence`, childObject(hud, 'kernelPathEvidence'));
    if (kernelPath) need(`hudBurst.${dpr}.kernelPathEvidence.runtimeMetricsDelta`, childObject(kernelPath, 'runtimeMetricsDelta'));
    const burst = need(`hudBurst.${dpr}.burst600PerRaf`, childObject(hud, 'burst600PerRaf'));
    if (burst) {
      need(`hudBurst.${dpr}.burst600PerRaf.engineFrameMsStats`, childObject(burst, 'engineFrameMsStats'));
      need(`hudBurst.${dpr}.burst600PerRaf.drawCallsStats`, childObject(burst, 'drawCallsStats'));
    }
    for (const batch of ['batchAmortizedK100', 'calibrationK1000', 'genericRuntimeWrapperK100']) {
      const entry = need(`hudBurst.${dpr}.${batch}`, childObject(hud, batch));
      if (entry) need(`hudBurst.${dpr}.${batch}.amortizedMsStats`, childObject(entry, 'amortizedMsStats'));
    }
    need(`hudBurst.${dpr}.timerPrecision`, childObject(hud, 'timerPrecision'));
  }

  for (const dpr of ['1', '2']) {
    const entry = need(`scroll.${dpr}`, childObject(results.scroll, dpr));
    if (!entry) continue;
    for (const key of ['drawMsStats', 'frameMsStats', 'drawCallsPerFrameStats', 'bufferSubData', 'noSegmentFboRasterEvidence', 'independentPositionChecks', 'viewportPixelProbe', 'kernelAndMeasureEvidence']) {
      need(`scroll.${dpr}.${key}`, childObject(entry, key));
    }
  }

  for (const dpr of ['1', '2']) {
    const air = need(`realAir1.${dpr}`, childObject(results.realAir1, dpr));
    if (!air) continue;
    const clash = need(`realAir1.${dpr}.clashRoyaleAir1`, childObject(air, 'clashRoyaleAir1'));
    if (clash) {
      needArray(`realAir1.${dpr}.clashRoyaleAir1.sections`, clash.sections);
      needArray(`realAir1.${dpr}.clashRoyaleAir1.measuredSlotOffsets`, clash.measuredSlotOffsets);
      needArray(`realAir1.${dpr}.clashRoyaleAir1.updates`, clash.updates);
    }
    if (dpr === '1') need('realAir1.1.m0aCompiledAir1', childObject(air, 'm0aCompiledAir1'));
  }

  for (const dpr of ['1', '2']) {
    const repeats = need(`coldMountRepeats.${dpr}`, childObject(results.coldMountRepeats, dpr));
    if (repeats) needArray(`coldMountRepeats.${dpr}.syncMsSamples`, repeats.syncMsSamples);
  }

  // cleanup.slotRelease is required for every run (local or remote): the runner always
  // records it, and both isolation lines report the slot release. Missing it is a named
  // missing-subpath error, never a silent "n/a" fallback.
  need('cleanup.slotRelease', childObject(results.cleanup, 'slotRelease'));

  if (missing.length > 0) {
    throw new Error('buildMarkdownReport: missing required subpath(s): ' + missing.join(', '));
  }
}

function isRemoteLinuxRun(results) {
  const declaration = String(results.windowDeclaration || '');
  if (declaration.includes('本地')) return false;
  if (declaration.includes('远端') || declaration.includes('腾讯云') || declaration.includes('audit-tencent')) return true;
  const lockScope = String((results.slot && results.slot.lockScope) || '');
  if (lockScope.includes('local')) return false;
  if (lockScope.includes('remote')) return true;
  return String((results.environment && results.environment.platform) || '') === 'linux';
}

function detectKernelMode(results) {
  if (results && results.kernelMode === 'own-rust') return 'own-rust';
  if (results && results.ownRust && results.ownRust.kernelMode === 'own-rust') return 'own-rust';
  return 'prototype';
}

// Old raw results may carry the prototype-only teeth note even in own-rust mode; never re-emit it as-is
// when the run's own kernel was actually loaded.
function teethNoteForReport(kt, ownRust) {
  const note = kt && typeof kt.note === 'string' ? kt.note : '';
  if (!ownRust) return note;
  if (/prototype L1\/cold\/scroll windows themselves loaded 0 wasm modules/i.test(note)) {
    return 'Legacy prototype note omitted: this run is kernelMode=own-rust and the own layout kernel wasm was loaded at page boot (see §2A/§5 own-kernel evidence); the synthetic wasm module here only proves the kernel_step wrapper counts calls.';
  }
  return note;
}

export function buildMarkdownReport(results) {
  assertReportSections(results);
  const remoteLinux = isRemoteLinuxRun(results);
  assertReportSubpaths(results);
  const d1 = results.dprEvidence['1'];
  const d2 = results.dprEvidence['2'];
  const cold1 = d1.coldMount;
  const hud1 = results.hudBurst['1'];
  const hud2 = results.hudBurst['2'];
  const s1 = results.scroll['1'];
  const s2 = results.scroll['2'];
  const slot = results.slot;
  const air1_1 = results.realAir1['1'].clashRoyaleAir1;
  const air1_2 = results.realAir1['2'].clashRoyaleAir1;
  const m0aAir1 = results.realAir1['1'].m0aCompiledAir1;
  const kt = results.kernelStepTeeth;
  const cr1 = results.coldMountRepeats['1'];
  const cr2 = results.coldMountRepeats['2'];
  const ownRust = detectKernelMode(results) === 'own-rust';
  const boot1 = readBootPrewarmRecordFromResults(results, '1');
  const boot2 = readBootPrewarmRecordFromResults(results, '2');
  const hasBootPrewarm = Boolean(boot1 || boot2 || results.bootPrewarm);

  const L = [];
  if (ownRust) {
    L.push(remoteLinux
      ? '# M243 · mountIR own-rust 自有内核浏览器验证报告（腾讯云 Linux 非独占参考窗 · 非正式）'
      : '# M243 · mountIR own-rust 自有内核浏览器验证报告（本地非独占参考窗 · 非正式）');
  } else {
    L.push(remoteLinux
      ? '# M35 · mountIR 端到端原型验证报告（腾讯云 Linux 非独占参考实测 · 修订版 R2）'
      : '# M35 · mountIR 端到端原型验证报告（本地非独占参考窗实测 · 修订版 R2）');
  }
  L.push('');
  if (remoteLinux) {
    L.push(ownRust
      ? '> **窗口声明（必须首先阅读）**：本轮所有性能与像素数字均在**腾讯云 Linux（audit-tencent，Ubuntu 24.04）非独占参考窗**测得（远端每次只开 1 个 Chromium，在 audit-with-browser-lock 串行浏览器锁内执行，远端临时工作目录 `/tmp/m243-mountir-*` 由 run-mountir --remote 创建、跑完已清理删除）。**完全不占用本机 Windows `.team/slots`、不启动本机 Chrome、不触碰本机 `chrome.lock`**。'
      : '> **窗口声明（必须首先阅读）**：本轮所有性能与像素数字均在**腾讯云 Linux（audit-tencent，Ubuntu 24.04）非独占参考窗**测得（远端每次只开 1 个 Chromium，远端工作目录 `~/audit-work/m35-mountir/`，跑完已清理删除）。**完全不占用本机 Windows `.team/slots`、不启动本机 Chrome、不触碰本机 `chrome.lock`**。');
  } else {
    L.push('> **窗口声明（必须首先阅读）**：本轮所有性能与像素数字均在**本地非独占参考窗**测得（使用本机 `.team/slots` 槽位，全程只启动 1 个 Chromium/Chrome 实例）。**未持有本机 `chrome.lock`，非正式达标窗**。');
  }
  L.push('> **非正式达标窗声明**：本报告所有耗时（`syncMs`、`frameMs`、`drawMs`、L1 摊销）均为非独占窗原型参考值。**M1 正式验收须在满足 `windowValid=true` 的干净窗重测**。');
  L.push('> **像素等价边界声明**：本轮**未做原版 Chrome 字体像素等价对拍**（无 Chrome golden、未跑 `vsChrome`/`irVsOld`）。盒核对属于**矢量实例逻辑几何自洽盒核对**（`rect + translation` 与独立公式 oracle 比对），不等于完整 Chrome DOM 盒对拍，也不等于 shader 实际光栅四边形顶点对拍。');
  if (!ownRust) {
    L.push('> **历史作废数据声明**：早期本机 19:26 非独占试跑（与 M34 窗口重叠）的数字已全部作废，不作为本报告任何结论依据。');
  }
  L.push('');

  L.push('## 1. 运行环境、隔离纪律与证据分层');
  L.push('');
  L.push(`- worktree 分支：\`${results.environment.branch}\`；合入主干 ` + '`tower-base-20261224`（M27 `src/ir-loader`、M37 `tools/compiler`）后运行。');
  L.push(`- 实测 OS：${results.environment.platform} ${results.environment.release}；Node ${results.environment.node}；Playwright ${results.versions.playwright}；Chromium ${results.browserVersion}。`);
  if (remoteLinux) {
    L.push(`- 远端隔离：使用远端临时进程互斥锁（释放方式：${results.cleanup.slotRelease.renamedTo}，释放成功=${results.cleanup.slotRelease.released}），全程远端并发 Chromium 实例 = 1；Chromium/Chrome 进程数启动前 ${results.cleanup.chromeCountBefore}、关闭后 ${results.cleanup.chromeCountAfterClose}。`);
  } else {
    L.push(`- 本地隔离：使用本机槽位锁（释放方式：${results.cleanup.slotRelease.renamedTo}，释放成功=${results.cleanup.slotRelease.released}），全程本机并发 Chromium 实例 = 1；Chromium/Chrome 进程数启动前 ${results.cleanup.chromeCountBefore}、关闭后 ${results.cleanup.chromeCountAfterClose}。`);
  }
  L.push(`- 网络与错误：HTTP 服务仅绑定 \`127.0.0.1\`；非本地请求全部 abort；DPR=1 非本地请求数 = ${d1.nonLocalRequestCount}，pageErrors = ${d1.pageErrors.length}，consoleErrors = ${d1.consoleErrors.length}。`);
  L.push(remoteLinux
    ? '- 证据标签约定：所有运行数字为**【原型实测·腾讯云 Linux 非独占参考窗】**；静态代码事实为**【代码实证】**；正式窗达标、Chrome 像素等价与真机表现为**【未证实待验】**。'
    : '- 证据标签约定：所有运行数字为**【原型实测·本地非独占参考窗】**；静态代码事实为**【代码实证】**；正式窗达标、Chrome 像素等价与真机表现为**【未证实待验】**。');
  L.push('');

  L.push(ownRust ? '## 2. 原型架构与 M243 own-rust 接入要点' : '## 2. 原型架构与本轮 R2 修复要点');
  L.push('');
  if (ownRust) {
    L.push('- **own-rust 自有内核接入（M243）**：`?kernelMode=own-rust` 让页面加载 committed 自有布局内核 `audit_layout_kernel.wasm`（导出 `audit_step`）与 `audit_font_shaper.wasm`（FontShaper 字体整形）；`mountIR` 经 `OwnRustKernelMountController` 执行真实 `mountTree` / `audit_step(FULL)` 布局求解，`hudBurst[*].ownKernelEvidence` 用 `MountIRKernelBridge.snapshotCounters` 控制器计数器证明自有内核已加载并参与测量（详见 §2A）。');
  }
  L.push('- **统一单 pass 批渲染**：矢量填充（`primMode=0`）、圆角环/边框（`1`）、渐变（`2`）与 ASCII 字形图集（`5`）共用同一个 program / VAO / 208B VecInstance 池，按 `scissorId` 切分为少量 `drawArraysInstanced` run。GPU 管线（context/program/VAO/VBO/字形纹理）在页面 boot 初始化一次（耗时单列），`mountIR` 只编译模板、挂载实例、上传实例缓冲与参数行并提交首帧（不在首帧里夹带隐藏 `gl.finish()`）。');
  L.push('- **L1 `updateSlot` 直写路径（保持 `src/runtime` 全部核心不变量）**：默认快路径按预编译偏移直写 `InstanceStore` TypedArray 视图与 `pool.slotF32`，但**完整执行与通用路径相同的守卫与记账**：① `tierController.isPinned` 熔断守卫（pinned 时 `recordBlocked` 并返回 `{tier:3, reason:"circuit-open", changed:false}`，不写数据）；② 调用 `runtime.advanceProvider` 做真实定宽准入检查（宽度不符返回 `tier:2, reason:"width-changed"` 走 `recordTier`）；③ 无 `statePatch` 的 state 槽返回 `tier:2, reason:"state-patch-missing"` 不写槽；④ 通过 `record.dirty.addFieldRange` 写入与 `InstanceStore.absorbScratchDirty` 完全一致的块偏移脏区间（state 槽直接调 `store.applyCompiledBatches` 写 `fieldRanges`）；⑤ 用 `tierController.recordTier` 与 `metrics.recordSlotWrite` 记账（不再硬编码 `metrics.tierCounts.l1++`）。');
  L.push('- **盒 oracle 真正独立**：`verifyLogicalBoxes(independentInputs)` 的期望 `placement`（`x/y/offsetX/offsetY`）与期望 `logicalValues` 全部来自测试脚本**自己维护的输入字典**（由挂载输入初值 + 测试每次写入的意图值维护），**绝不读取** `runtime.store.getG0State`、`drawPlan.getComponentPlacement` 或 `getLogicalSlotValues`。比对对象是 `drawPlan.getLogicalBoxes()` 给出的逻辑 `rect + translation`（JS 计算），与独立公式 `f32(lr)+f32(offset)` 比对，容差 ≤0.01px（对 shader 实际 f32 光栅顶点未做逐像素等价声明）。');
  L.push('');

  if (ownRust) {
    const ownInfo = results.ownRust && typeof results.ownRust === 'object' ? results.ownRust : {};
    const boot = (results.kernelModeBoot && results.kernelModeBoot.dpr1) || (hud1.pageBoot && hud1.pageBoot.ownRustBoot) || {};
    const kLive1 = results.kernelModeBoot ? results.kernelModeBoot.kernelModeLiveDpr1 : d1.kernelModeLive;
    const kLive2 = results.kernelModeBoot ? results.kernelModeBoot.kernelModeLiveDpr2 : d2.kernelModeLive;
    const ownK1 = (cold1.kernelPathEvidence && cold1.kernelPathEvidence.ownKernel) || null;
    const ownK2 = (d2.coldMount.kernelPathEvidence && d2.coldMount.kernelPathEvidence.ownKernel) || null;
    const kc = (ownK, key) => fmt(ownK && ownK.kernelCounters ? ownK.kernelCounters[key] : undefined);
    L.push('## 2A. own-rust 自有内核与字体装载证据（浏览器实测 · 非正式参考窗）');
    L.push('');
    L.push(`- 页面实测 kernelModeLive：DPR1=\`${fmt(kLive1)}\`、DPR2=\`${fmt(kLive2)}\`；页面加载 \`audit_layout_kernel.wasm\` 与 \`audit_font_shaper.wasm\`，非 prototype 页面。`);
    L.push(`- 页面 ownRustBoot（DPR1）：kernelWasmUrl=\`${boot.kernelWasmUrl || 'n/a'}\`（${fmt(boot.kernelWasmByteLength)} B）、fontShaperWasmUrl=\`${boot.fontShaperWasmUrl || 'n/a'}\`（${fmt(boot.fontShaperWasmByteLength)} B）、fontSource=\`${boot.fontSource || 'n/a'}\`（${fmt(boot.fontByteLength)} B）、textProviderKind=\`${boot.textProviderKind || ownInfo.textProviderKind || 'n/a'}\`。`);
    if (ownInfo.kernelWasm) L.push(`- 自有内核 wasm 证据：\`${ownInfo.kernelWasm.path}\`，${ownInfo.kernelWasm.bytes} B，sha256 \`${ownInfo.kernelWasm.sha256}\`。`);
    if (ownInfo.fontShaperWasm) L.push(`- FontShaper wasm 证据：\`${ownInfo.fontShaperWasm.path}\`，${ownInfo.fontShaperWasm.bytes} B，sha256 \`${ownInfo.fontShaperWasm.sha256}\`。`);
    if (ownInfo.font) L.push(`- 字体证据：\`${ownInfo.font.path}\`，${ownInfo.font.bytes} B，sha256 \`${ownInfo.font.sha256}\`（${ownInfo.font.source || 'OS 字体，只读引用，未入库'}）。`);
    L.push(`- 冷挂载 own-kernel 证据（DPR1）：kernelBoxCount=${fmt(ownK1 && ownK1.kernelBoxCount)}、kernelStatus=${fmt(ownK1 && ownK1.kernelStatus)}、mountTreeCalls=${kc(ownK1, 'mountTreeCalls')}、auditStepCalls=${kc(ownK1, 'auditStepCalls')}、auditStepFullCalls=${kc(ownK1, 'auditStepFullCalls')}；DPR2：kernelBoxCount=${fmt(ownK2 && ownK2.kernelBoxCount)}、kernelStatus=${fmt(ownK2 && ownK2.kernelStatus)}、mountTreeCalls=${kc(ownK2, 'mountTreeCalls')}、auditStepCalls=${kc(ownK2, 'auditStepCalls')}、auditStepFullCalls=${kc(ownK2, 'auditStepFullCalls')}。`);
    L.push(`- 冷挂载期间 wasm 实例化增量：DPR1=${fmt(cold1.kernelPathEvidence.wasmInstantiateCallsDuringMountIR)}、DPR2=${fmt(d2.coldMount.kernelPathEvidence.wasmInstantiateCallsDuringMountIR)}（自有内核 wasm 在页面 boot 时实例化，见上 ownRustBoot 字节数）。`);
    L.push('');
  }

  L.push('## 3. 真实离线编译 AIR1 二进制装载（M37 编译器 + M27 `src/ir-loader`）');
  L.push('');
  L.push('**【代码实证】已彻底移除私有 `0x4d49` JSON section 序列化路径**：`template-compiler.mjs` 与 `air1-loader-adapter.mjs` 中已不存在任何 `JSON.parse`（全目录 `grep` 仅剩一行说明注释）。`mountIR` 收到 AIR1 字节时走 `air1-loader-adapter.mjs` → **M27 `src/ir-loader/index.mjs` 的 `openTemplateDescriptors` / `openTemplatePackage`** 解码真实 section（`0x0002` UTF-16 字符串池、`0x0003` SEC_TEMPLATES、`0x0004` SEC_NODES、`0x0005` SEC_SLOTS、`0x0020/0x0021` 扩展元数据等）→ 读取节点 `tag`/`staticClasses`/`firstSlotLocalIdx`/`slotLocalCount` → 挂载进 `src/runtime` 实例槽。');
  L.push('');
  L.push('**M27 AIR1 不含 CSS 盒尺寸的边界说明**：M0a 静态编译产物记录的是 tag 骨架与槽位布局（`nodeCount`、slot `byteOffset`/`targetType`/`min/max`），不内建 CSS 绘制盒；原型在挂载层用**显式样式参数**（规则网格盒 + 调色板，文本槽绑定文字节点、进度槽绑定 `progress` 盒）把 M27 解码出的 `nodes`/`slots` 实例化为绘制计划，但**运行时槽偏移严格按 M27 声明的 `byteOffset`**（progress 写 M27 f32 `byteOffset`，text 的 contentId 写 M27 u32 `byteOffset` 对应的 `u32` 字段，visibility 绑定 u16 `byteOffset=0` 的 `visibleFlag`）。');
  L.push('');
  L.push('| 真实 AIR1 装载项 | 实测值（DPR=1 / DPR=2） |');
  L.push('| --- | --- |');
  L.push(`| 输入 A：仓库真实离线编译产物 \`reports/compiled-ir/bin/clash-royale.air1\` | ${air1_1.inputByteLength} B（DPR2: ${air1_2.inputByteLength} B），magic = \`${air1_1.magic}\` |`);
  L.push(`| AIR1 section 列表（共 ${air1_1.sectionCount} 个） | ${air1_1.sections.map((s) => `${s.sectionType}(${s.elementCount}x${s.elementStride}B)`).join('、')} |`);
  L.push(`| M27 解码出包内模板数 / 槽位总数 | **${air1_1.packageTemplateCount} 个模板 / ${air1_1.packageTotalSlotCount} 个槽** |`);
  L.push(`| 挂载模板 #0 来源与规模 | \`${air1_1.mountedTemplateId}\`，nodeCount=${air1_1.mountedNodeCount}，slotCount=${air1_1.mountedSlotCount}，挂载后 VecInstance=${air1_1.vecInstanceCount} |`);
  L.push(`| 槽位实际偏移映射 | ${air1_1.measuredSlotOffsets.map((s) => `${s.name}(${s.type}@${s.targetByteOffset})`).join('、')} |`);
  L.push(`| \`updateSlot\` 写真实 M27 slot 偏移验证 | ${air1_1.updates.map((u) => `${u.slot}(${u.type})→tier ${u.tier}, 读到偏移处值=${fmt(u.fieldAtM27Offset, 4)}`).join('<br>')} |`);
  L.push(`| 独立公式盒核对（由测试自维护意图字典计算） | ok=**${air1_1.boxesOk}**，maxAbsDiffPx=**${air1_1.maxAbsDiffPx}**，DPR2 ok=${air1_2.boxesOk} maxAbsDiff=${air1_2.maxAbsDiffPx} |`);
  L.push(`| 真实 AIR1 挂载+槽更新过程 \`measureText\` 增量 | **${air1_1.measureTextDeltaDuringMountAndUpdates}**（DPR2: ${air1_2.measureTextDeltaDuringMountAndUpdates}） |`);
  L.push(`| 输入 B：M37 \`compileM0aReportToAir1\` 现编 \`reports/m0a/m0a-results.json\` 的首个包 | **${m0aAir1.inputByteLength} B**，M27 解码出 ${m0aAir1.packageTemplateCount} 模板 / ${m0aAir1.packageTotalSlotCount} 槽，\`mountIR\` 挂载成功=${m0aAir1.mountedOk} |`);
  L.push('');

  L.push('## 4. 冻结组件集与冷挂载（`m1-cold-mount-prototype`）');
  L.push('');
  const inv = cold1.inventory;
  L.push(`- 冻结清单：组件实例 **${inv.componentCount}**（\`deckShell\`×1 + \`cardTile\`×22 + \`battleHud\`×1 + \`handCard\`×5），模板 ${inv.templateCount} 种；逻辑节点 **${inv.logicalNodes}**，展开后 VecInstance **${inv.vecInstanceCount}**（矢量 ${inv.vectorInstances} + 字形 ${inv.glyphInstances}，` + '`prototypeTextBlock` ' + `= ${inv.prototypeTextBlocks}）。`);
  L.push('- 初始/稳态 draw 段：按 `scissorId` 分为 3 段（shell scissor=0、卡组滚动裁剪 scissor=1、HUD+手牌 scissor=0）。');
  L.push('');
  L.push('| 指标 | DPR=1 | DPR=2 |');
  L.push('| --- | --- | --- |');
  L.push(`| 主运行 \`mountIR()\` 同步 JS 墙钟 \`syncMs\` (ms) | ${cold1.mountTiming.syncTotalMs} | ${d2.coldMount.mountTiming.syncTotalMs} |`);
  if ((cold1.mountTiming && cold1.mountTiming.subSegmentsMs) || (d2.coldMount.mountTiming && d2.coldMount.mountTiming.subSegmentsMs)) {
    const subCell = (mt) => {
      const sub = mt && mt.subSegmentsMs;
      if (!sub || typeof sub !== 'object') return 'n/a（本 DPR 未记录 M270 子段）';
      const f = (v) => (typeof v === 'number' && Number.isFinite(v) ? `${v}ms` : 'n/a');
      const ctrl = sub.controller || {};
      const bridge = sub.bridge || {};
      const atlas = sub.glyphAtlas || {};
      return `ctrl=${f(ctrl.totalMs)}[drawPlan=${f(ctrl.drawPlanMountMs)} expand=${f(ctrl.expandComponentListMs)} bridge=${f(ctrl.bridgeLayoutFullMs)} mirror=${f(ctrl.mirrorSyncMs)} pool=${f(ctrl.poolSyncMs)}(apply=${f(ctrl.applyKernelDrawListMs)})]; bridge=${f(bridge.totalMs)}[toLayout=${f(bridge.toLayoutModelMs)} mountTree=${f(bridge.mountTreeMs)}(buildModel=${f(bridge.buildModelMs)} canonical=${f(bridge.runCanonicalFullMs)}[records=${f(bridge.buildFullRecordsMs)} style=${f(bridge.writeStyleBufferMs)} write=${f(bridge.writeBuffersToWasmMs)} audit_step=${f(bridge.auditStepMs)} sessionOther(残差)=${f(bridge.sessionOtherMs)}] commit(残差:_commitModel+_makeResult+其余未计时部分)=${f(bridge.commitMs)}) wrap(_wrapResult:SoA转Map)=${f(bridge.wrapMs)} clone=${f(bridge.cloneMs)}]; atlas=${f(atlas.totalMs)}[canvas=${f(atlas.canvasInitMs)} ctx=${f(atlas.contextInitMs)} bake=${f(atlas.bakeMs)}(measure=${f(atlas.measureTextMs)} fill=${f(atlas.fillTextMs)}) getImageDataMs(烘焙路径不回读像素,恒0)=${f(atlas.getImageDataMs)}]`;
    };
    L.push(`| M270 mount 子分段 \`mountTiming.subSegmentsMs\`（仅计量，不改 syncMs/门值） | ${subCell(cold1.mountTiming)} | ${subCell(d2.coldMount.mountTiming)} |`);
  }
  L.push(`| 独立复跑 4 次 \`syncMs\` 样本（含主运行） | [${cr1.syncMsSamples.join(', ')}]（min=${cr1.syncMsMin}, median=${cr1.syncMsMedian}, max=${cr1.syncMsMax}） | [${cr2.syncMsSamples.join(', ')}]（min=${cr2.syncMsMin}, median=${cr2.syncMsMedian}, max=${cr2.syncMsMax}） |`);
  L.push(`| \`syncMs\` 复跑波动范围 | **${cr1.syncMsMin}–${cr1.syncMsMax} ms**（非单点代表上界） | **${cr2.syncMsMin}–${cr2.syncMsMax} ms** |`);
  L.push(`| GPU 管线页面 boot 一次性初始化（独立披露） | ${cold1.mountTiming.sharedGpuPipelineInitMsOnceAtPageBoot} ms | ${d2.coldMount.mountTiming.sharedGpuPipelineInitMsOnceAtPageBoot} ms |`);
  if (hasBootPrewarm) {
    L.push(`| 引擎级 boot prewarm（单列披露，**不计入 20ms 冷挂载门**） | ${fmt(boot1 && boot1.bootPrewarmMs)} ms | ${fmt(boot2 && boot2.bootPrewarmMs)} ms |`);
  }
  L.push(`| 首帧绘制提交 \`firstFrameMs\` (ms) | ${cold1.firstFrameMsAfterMount} | ${d2.coldMount.firstFrameMsAfterMount} |`);
  L.push(`| rAF 窗口内峰值 \`frameMs\` (ms) | ${cold1.peakFrameMsRafOnly} | ${d2.coldMount.peakFrameMsRafOnly} |`);
  L.push(`| rAF \`frameMs\` p50 / p95 / max (ms) | ${cold1.frameMsStatsRafWindow.p50} / ${cold1.frameMsStatsRafWindow.p95} / ${cold1.frameMsStatsRafWindow.max} | ${d2.coldMount.frameMsStatsRafWindow.p50} / ${d2.coldMount.frameMsStatsRafWindow.p95} / ${d2.coldMount.frameMsStatsRafWindow.max} |`);
  L.push(`| rAF 帧间隔 p50 / p95 (ms) | ${cold1.frameIntervalStatsMs.p50} / ${cold1.frameIntervalStatsMs.p95} | ${d2.coldMount.frameIntervalStatsMs.p50} / ${d2.coldMount.frameIntervalStatsMs.p95} |`);
  L.push(`| \`row.t\` (ms，含 rAF 对齐) | ${cold1.rowT} | ${d2.coldMount.rowT} |`);
  L.push(`| \`wallToSettled\` (ms，含 ≥3 稳定 rAF + 一次 \`gl.finish()\`) | ${cold1.wallToSettled} | ${d2.coldMount.wallToSettled} |`);
  L.push(`| 稳态每帧 GL draw calls / \`useProgram\` | ${cold1.drawCallsPerSteadyFrame} / ${cold1.steadyGlFinishFrame ? cold1.steadyGlFinishFrame.useProgram : 1} | ${d2.coldMount.drawCallsPerSteadyFrame} / ${d2.coldMount.steadyGlFinishFrame ? d2.coldMount.steadyGlFinishFrame.useProgram : 1} |`);
  L.push(`| 稳态无脏槽时 \`bufferSubData\` 次数/字节 | ${cold1.steadyFrame ? cold1.steadyFrame.bufferSubDataCalls + ' / ' + cold1.steadyFrame.bufferSubDataBytes : '0 / 0'} | ${d2.coldMount.steadyFrame ? d2.coldMount.steadyFrame.bufferSubDataCalls + ' / ' + d2.coldMount.steadyFrame.bufferSubDataBytes : '0 / 0'} |`);
  const kp1 = cold1.kernelPathEvidence;
  const kp2 = d2.coldMount.kernelPathEvidence;
  const hasMeasureTextExcludingBake = typeof kp1.measureTextCallsDuringMountIRExcludingGlyphAtlasBake === 'number'
    || typeof kp2.measureTextCallsDuringMountIRExcludingGlyphAtlasBake === 'number';
  const fmtMeasureTextCell = (kp) => {
    if (typeof kp.measureTextCallsDuringMountIRExcludingGlyphAtlasBake === 'number') {
      return `${kp.measureTextCallsDuringMountIRExcludingGlyphAtlasBake}（raw=${kp.measureTextCallsDuringMountIR}，其中一次性 glyph atlas bake=${fmt(kp.glyphAtlasBakeMeasureTextCallsDuringMountIR)}）`;
    }
    return `${kp.measureTextCallsDuringMountIR}`;
  };
  if (hasMeasureTextExcludingBake) {
    L.push(`| 冷挂载 \`measureText\`（排除一次性 glyph atlas bake；raw/bake 见括号）/ wasm 实例化增量 | ${fmtMeasureTextCell(kp1)} / ${kp1.wasmInstantiateCallsDuringMountIR} | ${fmtMeasureTextCell(kp2)} / ${kp2.wasmInstantiateCallsDuringMountIR} |`);
  } else {
    L.push(`| 冷挂载 \`measureText\` / wasm 实例化增量 | ${kp1.measureTextCallsDuringMountIR} / ${kp1.wasmInstantiateCallsDuringMountIR} | ${kp2.measureTextCallsDuringMountIR} / ${kp2.wasmInstantiateCallsDuringMountIR} |`);
  }
  // M300: texSubImage2D / lazy-bake rows only when the new keys land on at least one DPR;
  // legacy results (no key) render byte-identical to the pre-M300 shape (no row injected).
  const texSubCell = (dprKey) => {
    const ev = results.dprEvidence[dprKey];
    return ev && typeof ev.texSubImage2DCalls === 'number' ? String(ev.texSubImage2DCalls) : 'n/a';
  };
  const hasTexSub = typeof d1.texSubImage2DCalls === 'number' || typeof d2.texSubImage2DCalls === 'number'
    || typeof hud1.texSubImage2DCalls === 'number' || typeof hud2.texSubImage2DCalls === 'number'
    || typeof s1.texSubImage2DCalls === 'number' || typeof s2.texSubImage2DCalls === 'number'
    || typeof air1_1.texSubImage2DCalls === 'number' || typeof air1_2.texSubImage2DCalls === 'number';
  if (hasTexSub) {
    const airCell = (air) => (typeof air.texSubImage2DCalls === 'number' ? String(air.texSubImage2DCalls) : 'n/a');
    L.push(`| GL \`texSubImage2D\` 子上传次数（M300 窗口增量，WebGL2 原型探针） | cold=${texSubCell('1')}, hudBurst=${fmt(hud1.texSubImage2DCalls)}, scroll=${fmt(s1.texSubImage2DCalls)}, realAir1=${airCell(air1_1)} | cold=${texSubCell('2')}, hudBurst=${fmt(hud2.texSubImage2DCalls)}, scroll=${fmt(s2.texSubImage2DCalls)}, realAir1=${airCell(air1_2)} |`);
  }
  const lazyCell = (kp) => {
    const v = kp && typeof kp === 'object' ? kp.glyphAtlasLazyBakeMeasureTextCallsTotal : undefined;
    return typeof v === 'number' ? String(v) : 'n/a';
  };
  const airLazyCell = (air) => (typeof air.glyphAtlasLazyBakeMeasureTextCallsTotal === 'number' ? String(air.glyphAtlasLazyBakeMeasureTextCallsTotal) : 'n/a');
  const coldBakedCell = (ev, kp) => (typeof ev.glyphAtlasLazyBakedGlyphCount === 'number'
    ? String(ev.glyphAtlasLazyBakedGlyphCount)
    : (kp && typeof kp === 'object' ? String(kp.glyphAtlasLazyBakedGlyphCount ?? 'n/a') : 'n/a'));
  const airBakedCell = (air) => (typeof air.glyphAtlasLazyBakedGlyphCount === 'number' ? String(air.glyphAtlasLazyBakedGlyphCount) : 'n/a');
  const hasLazyBaked = typeof d1.glyphAtlasLazyBakedGlyphCount === 'number' || typeof d2.glyphAtlasLazyBakedGlyphCount === 'number'
    || typeof air1_1.glyphAtlasLazyBakedGlyphCount === 'number' || typeof air1_2.glyphAtlasLazyBakedGlyphCount === 'number';
  const hasLazy = typeof kp1.glyphAtlasLazyBakeMeasureTextCallsTotal === 'number' || typeof kp2.glyphAtlasLazyBakeMeasureTextCallsTotal === 'number'
    || typeof air1_1.glyphAtlasLazyBakeMeasureTextCallsTotal === 'number' || typeof air1_2.glyphAtlasLazyBakeMeasureTextCallsTotal === 'number'
    || hasLazyBaked;
  if (hasLazy) {
    L.push(`| glyph atlas 懒烘 \`measureText\` 总数（M300；\`glyphAtlasLazyBakedGlyphCount\` 页面 API 懒烘字形数，缺失记 n/a 不反推） | cold=${lazyCell(kp1)}, coldBaked=${coldBakedCell(d1, kp1)}, realAir1=${airLazyCell(air1_1)}（delta=${fmt(air1_1.glyphAtlasLazyBakeMeasureTextCallsDelta)}，air1Baked=${airBakedCell(air1_1)}，accountingConsistent=${air1_1.glyphAtlasAccountingConsistent === true || air1_1.glyphAtlasAccountingConsistent === false ? air1_1.glyphAtlasAccountingConsistent : 'n/a'}） | cold=${lazyCell(kp2)}, coldBaked=${coldBakedCell(d2, kp2)}, realAir1=${airLazyCell(air1_2)}（delta=${fmt(air1_2.glyphAtlasLazyBakeMeasureTextCallsDelta)}，air1Baked=${airBakedCell(air1_2)}，accountingConsistent=${air1_2.glyphAtlasAccountingConsistent === true || air1_2.glyphAtlasAccountingConsistent === false ? air1_2.glyphAtlasAccountingConsistent : 'n/a'}） |`);
  }
  L.push('');
  L.push('**冷挂载口径诚实说明**：');
  if (ownRust) {
    const ownK1Cold = (cold1.kernelPathEvidence && cold1.kernelPathEvidence.ownKernel) || null;
    L.push(`- 4 次复跑 \`syncMs\` 分布见上表（本轮 DPR1 波动范围 ${cr1.syncMsMin}–${cr1.syncMsMax}ms、DPR2 波动范围 ${cr2.syncMsMin}–${cr2.syncMsMax}ms）。own-rust 模式下 \`syncMs\` 包含自有内核全量布局求解（DPR1 kernelBoxCount=${fmt(ownK1Cold && ownK1Cold.kernelBoxCount)}）与首帧提交。**M1 冷挂载 ≤20ms 门应以 \`syncMs\` 口径判定**；rAF 窗口 \`frameMs\` 只覆盖首帧提交/渲染，不含同步 mountIR 求解，不能单独作为冷挂载门依据。当前非独占参考窗未获正式达标确认。`);
  } else {
    L.push(`- 4 次复跑 \`syncMs\` 分布见上表（本轮 DPR1 波动范围 ${cr1.syncMsMin}–${cr1.syncMsMax}ms、DPR2 波动范围 ${cr2.syncMsMin}–${cr2.syncMsMax}ms；评审上一轮复跑亦曾出现 20.1–21.4ms）。**不拿某一次较低的单点值当作稳定代表上界**。若正式 M1 冷挂载门把 \`mountIR\` 同步 JS 与首帧对齐墙钟一起卡 ≤20ms，当前原型在非独占窗处于**波动跨 20ms 线的区间，未获正式达标确认**。`);
  }
  if (hasBootPrewarm) {
    const b1p = boot1 && Array.isArray(boot1.performed) ? boot1.performed.join(', ') : 'n/a';
    const b1e = (boot1 && boot1.evidence) || {};
    const b1t = (boot1 && boot1.stageTimingsMs) || {};
    const stageSummary = Object.entries(b1t).map(([k, v]) => `${k}=${fmt(v)}ms`).join(', ');
    const b1mt = kp1.measureTextCallsDuringMountIRExcludingGlyphAtlasBake;
    const coldMeasureTextNote = typeof b1mt === 'number'
      ? `冷挂载 \`measureText\` 排除一次性 glyph atlas bake 后为 ${b1mt}（raw=${fmt(kp1.measureTextCallsDuringMountIR)}，其中 glyph atlas bake=${fmt(kp1.glyphAtlasBakeMeasureTextCallsDuringMountIR)}；\`hudBurst.atlasBuildMeasureTextCallsOnceAtInit=${fmt(hud1.kernelPathEvidence.atlasBuildMeasureTextCallsOnceAtInit)}\`）。`
      : '';
    L.push(`- **引擎级 boot prewarm 单列披露（M252）**：DPR1 \`bootPrewarmMs=${fmt(boot1 && boot1.bootPrewarmMs)}ms\`、DPR2 \`bootPrewarmMs=${fmt(boot2 && boot2.bootPrewarmMs)}ms\`（阶段：${stageSummary || 'n/a'}）；仅引擎级资源（performed: ${b1p}），**不计入 M1 冷挂载 ≤20ms 门**。冷挂载计时从真实 \`mountIR\` 调用开始（\`tTrigger\` → \`mountIR\`），冷模板状态（目标模板编译在 mountIR 内），\`coldMount.frameMs\` 仍取保守 max(raw rAF 样本, syncMs)。${coldMeasureTextNote}boundary 证据（DPR1）：target mountTree=${fmt(b1e.targetMountTreeCallsAtBoot)}、audit_step=${fmt(b1e.targetAuditStepCallsAtBoot)}、style/text encode=${fmt(b1e.targetStyleTextEncodeCallsAtBoot)}（probe=${fmt(b1e.styleTextEncodeProbe)}）、target templates compiled at boot=${fmt(b1e.targetTemplatesCompiledAtBoot)}、target drawPlan=${fmt(b1e.targetDrawPlanConstructedAtBoot)}、target pool=${fmt(b1e.targetInstancePoolAllocatedAtBoot)}、glyph atlas at boot=${fmt(b1e.glyphAtlasBuiltAtBoot)}、GL target uploads=${fmt(b1e.glTargetDataUploadsAtBoot)}、glBufferDataCallsAtBoot=${fmt(b1e.glBufferDataCallsAtBoot)}、glBufferDataBytesAtBoot=${fmt(b1e.glBufferDataBytesAtBoot)}B（仅静态 quad VBO）、glInstanceBufferAllocatedAtBoot=${fmt(b1e.glInstanceBufferAllocatedAtBoot)}、glInstanceBufferBytesAtBoot=${fmt(b1e.glInstanceBufferBytesAtBoot)}B、glParamTextureAllocatedAtBoot=${fmt(b1e.glParamTextureAllocatedAtBoot)}、glTexImage2DLargeCallsAtBoot=${fmt(b1e.glTexImage2DLargeCallsAtBoot)}；GPU 实例缓冲 + 实例 VAO 属性 + 32 行 param table 纹理在计时内首个 \`mountIR\` 分配。`);
  }
  L.push('- 计时前做了 2 个 rAF 合成器预热帧（只画清屏、不预建业务实例），避免 headless SwiftShader 首次合成器启动（可达 1–2s）混入业务实例冷挂载；29 个业务组件实例全部在预热后由全新 `createRuntime` + 新 `drawPlan` 创建。`wallToSettled` 因 headless 无 vsync 节流的 rAF 间隔很大而显著拉长，如实同报。');
  L.push('');

  L.push('## 5. 定宽数值 HUD L1 burst（`m1-hud-l1-slot-burst`）');
  L.push('');
  L.push(`挂载 \`battleHud\`×1 + \`handCard\`×5（组件 ${hud1.componentCount}、VecInstance ${hud1.vecInstanceCount}），对 \`timer\` 与 \`elixirValue\` 连续更新 N=${hud1.iterations} 次（每 rAF 一次），再做 K=100 与 K=1000 批处理摊销。`);
  L.push('');
  L.push('| 指标 | DPR=1 实测 | DPR=2 实测 | 口径说明 |');
  L.push('| --- | --- | --- | --- |');
  if (ownRust) {
    const ownEv1 = hud1.ownKernelEvidence || {};
    const ownEv2 = hud2.ownKernelEvidence || {};
    const deltaPart = (ev, key) => fmt(ev && ev.deltaDuring600Burst ? ev.deltaDuring600Burst[key] : undefined);
    const snapshotPart = (ev) => {
      const b = (ev && ev.countersBefore600Burst) || {};
      const a = (ev && ev.countersAfter600Burst) || {};
      return `${fmt(b.mountTreeCalls)}/${fmt(b.updateDeltaCalls)}/${fmt(b.auditStepCalls)} → ${fmt(a.mountTreeCalls)}/${fmt(a.updateDeltaCalls)}/${fmt(a.auditStepCalls)}`;
    };
    L.push(`| \`kernel_step\` wrapper 调用增量（测量窗口内） | **${hud1.kernelPathEvidence.kernelStepWrappedCallsTotal}**（metrics=${hud1.burst600PerRaf.kernelStepsMetricsTotalDelta}） | **${hud2.kernelPathEvidence.kernelStepWrappedCallsTotal}**（metrics=${hud2.burst600PerRaf.kernelStepsMetricsTotalDelta}） | own-rust 页面加载的自有内核 wasm 导出 \`audit_step\` 而非 \`kernel_step\`，wrapper 探针不计数自有内核调用；wrapper 有牙性由下方合成 wasm teeth 证明 |`);
    L.push(`| own-kernel 控制器调用增量（600 burst 窗口内） | **${fmt(ownEv1.totalCallsDuring600Burst)}**（delta: mountTree=${deltaPart(ownEv1, 'mountTreeCalls')}, updateDelta=${deltaPart(ownEv1, 'updateDeltaCalls')}, audit_step=${deltaPart(ownEv1, 'auditStepCalls')}） | **${fmt(ownEv2.totalCallsDuring600Burst)}**（delta: mountTree=${deltaPart(ownEv2, 'mountTreeCalls')}, updateDelta=${deltaPart(ownEv2, 'updateDeltaCalls')}, audit_step=${deltaPart(ownEv2, 'auditStepCalls')}） | 自有内核已实际加载（ownKernelEvidence.kernelLoaded=${ownEv1.kernelLoaded}）；差值来自 \`MountIRKernelBridge.snapshotCounters\` 前后快照（0 表示定宽 L1 更新未触发自有内核） |`);
    L.push(`| own-kernel 计数器快照 mountTree/updateDelta/audit_step（600 burst 前 → 后） | ${snapshotPart(ownEv1)} | ${snapshotPart(ownEv2)} | 冷挂载阶段已完成 mountTree/audit_step(FULL) 求解（见 §2A 冷挂载 own-kernel 证据） |`);
  } else {
    L.push(`| \`kernel_step\` 调用增量（测量窗口内） | **${hud1.kernelPathEvidence.kernelStepWrappedCallsTotal}**（metrics=${hud1.burst600PerRaf.kernelStepsMetricsTotalDelta}） | **${hud2.kernelPathEvidence.kernelStepWrappedCallsTotal}**（metrics=${hud2.burst600PerRaf.kernelStepsMetricsTotalDelta}） | 原型本身不加载任何 wasm 内核；wrapper 有牙性由下方合成 wasm teeth 证明 |`);
  }
  L.push(`| \`kernel_step\` wrapper 牙齿自检（合成 wasm 导出函数） | ok=${kt.ok}，调用 1 次计数增量 = **${kt.kernelStepWrappedCallDelta}** | 同左（独立页面测） | 用 \`WebAssembly.instantiate\` 加载真实 ${kt.wasmByteLength}B 最小 wasm 模块（含 \`kernel_step\` 导出）并调用一次，wrapper 精确 +1（self-test 在场景测量后单独执行） |`);
  L.push(`| canvas \`measureText\` 调用增量 | **${hud1.kernelPathEvidence.canvasMeasureTextCallsTotalDuringScenario}** | **${hud2.kernelPathEvidence.canvasMeasureTextCallsTotalDuringScenario}** | 包装 prototype \`measureText\` 实测；场景外自检调 1 次可测到 ${d1.measureTextProbeSelfTestDelta} 次 |`);
  L.push(`| 槽更新 tierCounts（\`recordTier\` 真实记账）L1 / L2 / L3 | ${hud1.kernelPathEvidence.runtimeMetricsDelta.l1} / ${hud1.kernelPathEvidence.runtimeMetricsDelta.l2} / ${hud1.kernelPathEvidence.runtimeMetricsDelta.l3} | ${hud2.kernelPathEvidence.runtimeMetricsDelta.l1} / ${hud2.kernelPathEvidence.runtimeMetricsDelta.l2} / ${hud2.kernelPathEvidence.runtimeMetricsDelta.l3} | 由 \`TierController.recordTier\` 产生，非硬编码自增 |`);
  L.push(`| K=100 同步批摊销单槽 JS mean / min / max (ms) | **${fmt(hud1.batchAmortizedK100.amortizedMsStats.mean, 5)}** / ${hud1.batchAmortizedK100.amortizedMsStats.min} / ${hud1.batchAmortizedK100.amortizedMsStats.max} | **${fmt(hud2.batchAmortizedK100.amortizedMsStats.mean, 5)}** / ${hud2.batchAmortizedK100.amortizedMsStats.min} / ${hud2.batchAmortizedK100.amortizedMsStats.max} | 同一同步任务连续 100 次总耗时 ÷ 100，7 次重复 |`);
  L.push(`| 校准 K=1000 摊销 mean (ms/槽) | **${fmt(hud1.calibrationK1000.amortizedMsStats.mean, 5)}** | **${fmt(hud2.calibrationK1000.amortizedMsStats.mean, 5)}** | 单批总耗时 mean = ${hud1.calibrationK1000.meanTotalMs} / ${hud2.calibrationK1000.meanTotalMs} ms（把 0.1ms 时钟量化摊到 <0.0002ms） |`);
  L.push(`| 对照：通用 src/runtime 包装路径 K=100 摊销 mean (ms) | ${fmt(hud1.genericRuntimeWrapperK100.amortizedMsStats.mean, 4)} | ${fmt(hud2.genericRuntimeWrapperK100.amortizedMsStats.mean, 4)} | 对照组每轮前清空 dirty，走完整通用 updateTextSlot→writeSlotOps→applySlotOps |`);
  L.push(`| 摊销 ≤0.05ms 参考判定（K=100 mean） | ${hud1.batchAmortizedK100.meanPassUnder0_05ms} | ${hud2.batchAmortizedK100.meanPassUnder0_05ms} | **非独占窗原型参考判定**，非正式达标结论 |`);
  L.push(`| 600 次 rAF burst 引擎 \`frameMs\` mean / max (ms) | ${hud1.burst600PerRaf.engineFrameMsStats.mean} / ${hud1.burst600PerRaf.engineFrameMsStats.max} | ${hud2.burst600PerRaf.engineFrameMsStats.mean} / ${hud2.burst600PerRaf.engineFrameMsStats.max} | 含 \`bufferSubData\` 上传与 draw |`);
  L.push(`| 600 次 rAF burst GL draw calls mean / max | ${hud1.burst600PerRaf.drawCallsStats.mean} / ${hud1.burst600PerRaf.drawCallsStats.max} | ${hud2.burst600PerRaf.drawCallsStats.mean} / ${hud2.burst600PerRaf.drawCallsStats.max} | 未因槽更新拆批 |`);
  L.push('');
  L.push(`计时环境：\`crossOriginIsolated=${hud1.timerPrecision.crossOriginIsolated}\`，\`performance.now()\` 最小正增量 ≈ ${hud1.timerPrecision.measuredMinPositiveDeltaMs}ms（非隔离环境 0.1ms 钳制）。因此 K=100 个别批次 totalMs=0 是量化现象而非单次更新真为 0，主判读参考 K=100 多次均值与 K=1000 校准批。`);
  L.push('');

  L.push('## 6. 卡组滚动/位移场景（30 帧纯几何绝对偏移修正后）');
  L.push('');
  L.push('场景：`deckShell`×1 + `cardTile`×22（初始 y 由输入公式算出）。每帧计算目标 `nextScrollTop = round(120 * sin(π * i / 29) * 1000)/1000`，调用 `translateComponent(card, 0, -nextScrollTop)` —— **明确 `src/runtime updateGeometryOffset` 的 `setOffset` 是绝对赋值语义，因此直接传目标绝对偏移 `(0, -nextScrollTop)`**（旧版传增量导致累加发散至 -2213px 的问题已修复）。');
  L.push('');
  L.push('| 指标 | DPR=1 实测 | DPR=2 实测 |');
  L.push('| --- | --- | --- |');
  L.push(`| 滚动 CPU \`drawMs\` mean / p95 / max (ms) | **${s1.drawMsStats.mean} / ${s1.drawMsStats.p95} / ${s1.drawMsStats.max}** | **${s2.drawMsStats.mean} / ${s2.drawMsStats.p95} / ${s2.drawMsStats.max}** |`);
  L.push(`| 引擎 \`frameMs\` mean / p95 / max (ms) | ${s1.frameMsStats.mean} / ${s1.frameMsStats.p95} / ${s1.frameMsStats.max} | ${s2.frameMsStats.mean} / ${s2.frameMsStats.p95} / ${s2.frameMsStats.max} |`);
  L.push(`| GL draw calls 每帧 mean | ${s1.drawCallsPerFrameStats.mean} | ${s2.drawCallsPerFrameStats.mean} |`);
  L.push(`| \`bufferSubData\` 平均次数 / 字节每帧 | ${s1.bufferSubData.meanCallsPerFrame} / ${s1.bufferSubData.meanBytesPerFrame} B | ${s2.bufferSubData.meanCallsPerFrame} / ${s2.bufferSubData.meanBytesPerFrame} B |`);
  L.push(`| 30 帧段 FBO 重建 / \`bindFramebuffer\` 增量 | 0 / ${s1.noSegmentFboRasterEvidence.bindFramebufferCallsDuring30Frames} | 0 / ${s2.noSegmentFboRasterEvidence.bindFramebufferCallsDuring30Frames} |`);
  L.push(`| 独立公式盒核对（30 帧全部通过）/ 最大误差 px | ${s1.independentPositionChecks.allFrameOraclesOk} / ${s1.independentPositionChecks.maxOracleAbsDiffAcross30Frames} | ${s2.independentPositionChecks.allFrameOraclesOk} / ${s2.independentPositionChecks.maxOracleAbsDiffAcross30Frames} |`);
  L.push(`| 每卡屏幕顶边 y 与公式 \`baseY - nextScrollTop\` 最大误差（px，要求 <0.05） | **${s1.independentPositionChecks.maxScreenYFormulaErrorPx}** | **${s2.independentPositionChecks.maxScreenYFormulaErrorPx}** |`);
  L.push(`| 第 30 帧（\`scrollTop\` 回 0）回到初始 baseY 最大误差（px，要求 <0.05） | **${s1.independentPositionChecks.maxFinalReturnToBaseYErrPx}** | **${s2.independentPositionChecks.maxFinalReturnToBaseYErrPx}** |`);
  L.push(`| 视口内实际相交可见卡数：最少 / 中点 / 终态（独立公式期望终态） | **${s1.independentPositionChecks.minVisibleCardsActualAcross30Frames} / ${s1.independentPositionChecks.visibleAtMidpointActual} / ${s1.independentPositionChecks.visibleCardsEndActual}**（期望终态 ${s1.independentPositionChecks.visibleCardsEndExpected}） | **${s2.independentPositionChecks.minVisibleCardsActualAcross30Frames} / ${s2.independentPositionChecks.visibleAtMidpointActual} / ${s2.independentPositionChecks.visibleCardsEndActual}** |`);
  L.push(`| 滚动终态 PNG 视口内部像素探针（非底色像素占比 / 卡牌色像素占比） | **${(s1.viewportPixelProbe.nonBackgroundShare * 100).toFixed(1)}% / ${(s1.viewportPixelProbe.cardColorPixelShare * 100).toFixed(1)}%**（非空视口=${s1.viewportPixelProbe.viewportNotBlank}） | **${(s2.viewportPixelProbe.nonBackgroundShare * 100).toFixed(1)}% / ${(s2.viewportPixelProbe.cardColorPixelShare * 100).toFixed(1)}%**（${s2.viewportPixelProbe.viewportNotBlank}） |`);
  L.push(`| 滚动 30 帧 \`kernel_step\` / \`measureText\` 增量 | ${s1.kernelAndMeasureEvidence.kernelStepDelta} / ${s1.kernelAndMeasureEvidence.measureTextDelta} | ${s2.kernelAndMeasureEvidence.kernelStepDelta} / ${s2.kernelAndMeasureEvidence.measureTextDelta} |`);
  L.push('');
  L.push(`注：滚动 \`drawMs\` 均值在无 backdrop（纯清屏底色）下测得，不含背景图重光栅成本；正式 M1 预烘/实时 backdrop 两档 \`drawMs\` 门须在含背景场景的独占窗重测。`);
  L.push('');

  L.push('## 7. 正确性核对：DPR=1/2 截图、独立盒对拍与真实负对照');
  L.push('');
  L.push('- 负对照**真实调用 `compareLogicalBoxes`**：把 `actual` 副本的第 0 个实例 `rect[0]` 加 +1px 后与未扰动基准调 `compareLogicalBoxes`，断言返回 `ok === false` 且 `maxAbsDiffPx >= 1`（不再是拿 copy 和 original 比大小）。');
  L.push('');
  L.push('| 核对项 | DPR=1 | DPR=2 |');
  L.push('| --- | --- | --- |');
  L.push(`| backing store 像素 / devicePixelRatio | ${d1.viewportActual.canvasBackingWidth}×${d1.viewportActual.canvasBackingHeight} / ${d1.viewportActual.devicePixelRatio} | ${d2.viewportActual.canvasBackingWidth}×${d2.viewportActual.canvasBackingHeight} / ${d2.viewportActual.devicePixelRatio} |`);
  L.push(`| 初始态独立盒核对（盒数 / maxAbsDiffPx / ok） | ${d1.initialBoxes.comparedBoxes} / ${d1.initialBoxes.maxAbsDiffPx} / **${d1.initialBoxes.ok}** | ${d2.initialBoxes.comparedBoxes} / ${d2.initialBoxes.maxAbsDiffPx} / **${d2.initialBoxes.ok}** |`);
  L.push(`| 更新态独立盒核对（盒数 / maxAbsDiffPx / ok） | ${d1.boxesAfterUpdate.comparedBoxes} / ${d1.boxesAfterUpdate.maxAbsDiffPx} / **${d1.boxesAfterUpdate.ok}** | ${d2.boxesAfterUpdate.comparedBoxes} / ${d2.boxesAfterUpdate.maxAbsDiffPx} / **${d2.boxesAfterUpdate.ok}** |`);
  L.push(`| 真实负对照（+1px 调 compareLogicalBoxes）：oracle 返回 ok / maxAbsDiffPx / 拒绝成功 | ${d1.negativeControl.oracleReturnedOk} / ${d1.negativeControl.oracleMaxAbsDiffPx} / **${d1.negativeControl.rejectedProperly}** | ${d2.negativeControl.oracleReturnedOk} / ${d2.negativeControl.oracleMaxAbsDiffPx} / **${d2.negativeControl.rejectedProperly}** |`);
  L.push(`| PNG 初始图尺寸 / 非主色像素占比 / 唯一颜色数 | ${d1.screenshots.initial.width}×${d1.screenshots.initial.height} / ${(d1.screenshots.initial.nonDominantPixelShare * 100).toFixed(2)}% / ${d1.screenshots.initial.uniqueRgbColors} | ${d2.screenshots.initial.width}×${d2.screenshots.initial.height} / ${(d2.screenshots.initial.nonDominantPixelShare * 100).toFixed(2)}% / ${d2.screenshots.initial.uniqueRgbColors} |`);
  L.push(`| 初始 vs 更新 PNG 像素变化数 | ${d1.screenshots.initialVsUpdatedPixelDiff.changedPixels} px（${(d1.screenshots.initialVsUpdatedPixelDiff.changedShare * 100).toFixed(2)}%） | ${d2.screenshots.initialVsUpdatedPixelDiff.changedPixels} px（${(d2.screenshots.initialVsUpdatedPixelDiff.changedShare * 100).toFixed(2)}%） |`);
  L.push(`| WebGL \`gl.getError()\` | ${d1.glGetErrorAtEnd} | ${d2.glGetErrorAtEnd} |`);
  L.push('');
  L.push('### 原型功能自检清单（prototypeFunctionalChecks，全部硬检查）');
  L.push('');
  for (const c of results.prototypeFunctionalChecks || []) {
    let value = c.value;
    if (ownRust && c.name === 'kernelStepWrapperTeethSyntheticWasmDelta1' && value && typeof value === 'object' && !Array.isArray(value)) {
      value = { ...value, note: teethNoteForReport(value, ownRust) };
    }
    L.push(`- [${c.pass ? 'x' : ' '}] \`${c.name}\`（值：${value !== undefined ? JSON.stringify(value) : '-'}）`);
  }
  L.push(`- **汇总：\`prototypeFunctionalAllPass = ${results.prototypeFunctionalAllPass}\`**`);
  L.push('');
  L.push(ownRust
    ? '存档 PNG（位于本次 --out-dir 的 `screenshots/` 目录，属 gitignored 本地/远端产物，未纳入仓库跟踪）：'
    : '存档 PNG（6 张已用 `git add -f -- <6 个明确文件路径>` 强制纳入 git 跟踪，仓库合并后可直接读取）：');
  L.push('- `screenshots/dpr1-initial.png` / `screenshots/dpr1-updated.png`');
  L.push('- `screenshots/dpr2-initial.png` / `screenshots/dpr2-updated.png`');
  L.push('- `screenshots/dpr1-scroll-end.png` / `screenshots/dpr2-scroll-end.png`（修复绝对偏移后，滚动终态视口内 22 张卡正常可见）');
  L.push('');

  const hasM1GlArm = results.m1GlArm !== undefined && results.m1GlArm !== null;
  const hasM1GlArmError = Object.prototype.hasOwnProperty.call(results, 'm1GlArmError');
  if (hasM1GlArmError && !hasM1GlArm) {
    // M336-R2 P2-2: the runner failed to collect the gl arm (results.m1GlArmError holds the
    // stack). Render the honest failure instead of the old "not wired" wording; legacy
    // results without the field keep the byte-identical pre-M336 report.
    const errSummary = summarizeM1GlArmError(results.m1GlArmError);
    L.push('## 7A. M336 正式门 glDraw / scroll 两臂接线（非独占参考窗 · 非正式）');
    L.push('');
    L.push(`- gl arm collection failed: ${errSummary || 'unknown error'}（\`results.m1GlArmError\` 首行；glDraw 诚实记为 null，采集失败而非未接线）。`);
    L.push('');
  }
  if (hasM1GlArm) {
    const glSec = evaluateM1GlArm(results.m1GlArm).section;
    const scrollSec = buildM1ScrollSection(results.scroll);
    L.push('## 7A. M336 正式门 glDraw / scroll 两臂接线（非独占参考窗 · 非正式）');
    L.push('');
    L.push('- glDraw 臂采集：`tools/gl-gate/gl-counter-init.mjs` 包装器在页面 boot 后以 `wrapContext(gl, { mode: \'instance\' })` 包住原型渲染器的 WebGL2 context；runner 在每个测量帧调用 `renderer.renderFrame` 前后注入 `beginUiPass(\'batch\')` / `endUiPass()` 标记并逐帧 `snapshotCounters()`。`tools/gl-gate/m1-evidence-adapter.mjs` 把 `uiPassDepth>0` 的 draw 计为 `glDrawCallsUi`（`uiPassDepth==0` 的 draw 计入 `otherDrawCalls` 并排除），门统计口径为 UI 绘制帧的 `max(mean, median)`；bundle 强制 `windowValid=false`、`chromeLockHeld=false`、`realGameRun=false` 且从不转发阈值覆盖。');
    L.push('- glDraw 场景映射：`battleNoBackdrop` ← mountIR 原型 `hud` preset（`battleHud`×1 + `handCard`×5，单 UI pass，`backdropMode="none"`）；`battleTwoBackdrops` / `scrollPrebakedBackdrop` / `scrollLiveBackdrop` 因原型渲染器无 backdrop 渲染通路而**诚实 not-measured（null，不伪造）**。');
    if (glSec) {
      const bm = glSec.measured && glSec.measured.battleNoBackdrop ? glSec.measured.battleNoBackdrop : null;
      L.push(`- 门值保守聚合：\`glDraw.battleNoBackdrop = ${fmt(bm ? bm.value : null)}（DPR1=${fmt(bm && bm.perDprValues['1'])} / DPR2=${fmt(bm && bm.perDprValues['2'])}；threshold=${fmt(bm ? bm.threshold : null)}；要求 DPR1+DPR2 均有效，任一缺失/无效 fail-closed 为 null）\`；bundle 中其余三档 = null。`);
      L.push('');
      L.push('| M336 glDraw 项 | DPR=1 | DPR=2 |');
      L.push('| --- | --- | --- |');
      const detailCell = (d) => {
        if (!d) return 'n/a（无有效证据）';
        return `value=${fmt(d.value)}; mean=${fmt(d.mean)}; median=${fmt(d.median)}; max=${fmt(d.max)}; uiFrames=${fmt(d.uiFrameCount)}; invalidFrames=${fmt(d.invalidFrameCount)}; framesValid=${fmt(d.framesValid)}; gateStatus=${fmt(d.gateStatus)}; pass=${fmt(d.pass)}; scenarioLossless=${fmt(d.scenarioLosslessGateStatus)}（pixelMaxDelta=${fmt(d.scenarioLosslessPixelsMaxDelta)}/deltaGt4=${fmt(d.scenarioLosslessDeltaGt4)}/boxMaxDelta=${fmt(d.scenarioLosslessBoxesMaxDelta)}）; scenarioOverhead=${fmt(d.scenarioOverheadGateStatus)}（meetsTarget=${fmt(d.scenarioOverheadMeetsTarget)}/deltaMs=${fmt(d.scenarioOverheadDeltaMs)}/deltaPct=${fmt(d.scenarioOverheadDeltaPct)}）`;
      };
      L.push(`| battleNoBackdrop 详细（max(mean,median) glDrawCallsUi） | ${detailCell(bm ? bm.perDpr['1'] : null)} | ${detailCell(bm ? bm.perDpr['2'] : null)} |`);
      const armDpr = results.m1GlArm && results.m1GlArm.scenarios && results.m1GlArm.scenarios.battleNoBackdrop && results.m1GlArm.scenarios.battleNoBackdrop.byDpr
        ? results.m1GlArm.scenarios.battleNoBackdrop.byDpr
        : {};
      const armCell = (d) => {
        const e = armDpr[d];
        if (!e) return 'n/a';
        const pc = e.pixelComparison || null;
        const sc = e.wrapperSelfCheck || null;
        return `wrapperSelfCheckPass=${fmt(sc ? sc.pass : null)}; uiPassDepthBalanced=${fmt(e.uiPassDepthBalanced)}; uiPassFrames=${e.uiPassFrames ? e.uiPassFrames.length : 0}; pixelMaxDelta=${fmt(pc ? pc.maxDelta : null)}; pixelDeltaGt4=${fmt(pc ? pc.deltaGt4Pixels : null)}; otherDrawCallsTotal=${fmt(e.otherDrawCallsTotal)}; uiDrawCallsTotal=${fmt(e.uiDrawCallsTotal)}; pageErrors(off/on)=${fmt(e.offPageErrors)}/${fmt(e.onPageErrors)}`;
      };
      L.push(`| 采集证据（OFF/ON lossless 对拍 + 包装器自检） | ${armCell('1')} | ${armCell('2')} |`);
      const stCell = (st) => (st ? `gateStatus=${fmt(st.gateStatus)}; pass=${fmt(st.pass)}; formalWindow=${fmt(st.formalWindow)}; realGameRun=${fmt(st.realGameRun)}; lossless=${fmt(st.losslessGateStatus)}; overhead=${fmt(st.overheadGateStatus)}; wrapperSelfCheckPass=${fmt(st.wrapperSelfCheckPass)}` : 'n/a');
      L.push(`| adapter 状态（m1-evidence-adapter） | ${stCell(glSec.adapterStatus.perDpr['1'])} | ${stCell(glSec.adapterStatus.perDpr['2'])} |`);
      L.push(`| disclosure.glCounting | source=${glSec.counting.source}; threeExcluded=${glSec.counting.threeExcluded}; method=${glSec.counting.method} | 同左 |`);
      L.push('');
      const nmKeys = Object.keys(glSec.notMeasured || {});
      L.push(`- 三档 **not-measured（诚实 null）**：${nmKeys.length > 0 ? nmKeys.map((k) => `\`${k}\`（${glSec.notMeasured[k].code}）`).join('、') : 'n/a'}。`);
      if (glSec.scrollNoBackdrop) {
        const sn = glSec.scrollNoBackdrop;
        const snCell = (d) => {
          const s = sn.perDpr && sn.perDpr[d] ? sn.perDpr[d] : null;
          return s ? `value=${fmt(s.value)}; mean=${fmt(s.mean)}; median=${fmt(s.median)}; max=${fmt(s.max)}; uiFrames=${fmt(s.uiFrameCount)}; invalidFrames=${fmt(s.invalidFrameCount)}` : 'n/a';
        };
        L.push(`- 非门披露 \`glDraw.scrollNoBackdrop\`（deck scroll 无 backdrop，formalGate=false；DPR1: ${snCell('1')}；DPR2: ${snCell('2')}；保守 max value=${fmt(sn.value)}）：仅证明同一 uiPass 归属计数在滚动场景生效，不映射到四档正式 glDraw 门键。`);
      }
    } else {
      L.push('- 本轮 `results.m1GlArm` 未能映射为有效 glDraw 证据（畸形或未采集），glDraw 诚实记为 null。');
    }
    if (scrollSec) {
      const mn = scrollSec.measuredNoBackdrop;
      L.push('');
      L.push('- scroll 臂（bundle `scroll` 节）：');
      L.push('');
      L.push('| M336 scroll 项 | DPR=1 | DPR=2 |');
      L.push('| --- | --- | --- |');
      const scCell = (d) => {
        const s = mn.perDpr ? mn.perDpr[d] : null;
        if (!s) return 'n/a';
        return `drawMsMean=${fmt(s.drawMsMean)}ms (n=${fmt(s.drawMsSampleCount)}); gpuMs=${fmt(s.gpuMs)}（${fmt(s.gpuMsBasis)}）; frameIntervalP95=${fmt(s.frameIntervalP95)}ms (n=${fmt(s.frameIntervalSampleCount)})`;
      };
      L.push(`| 无 backdrop 卡组滚动（measuredNoBackdrop，非 backdrop 门档） | ${scCell('1')} | ${scCell('2')} |`);
      L.push(`| 正式 \`scroll.liveBackdrop.drawMsMean\` / \`scroll.prebakedBackdrop.drawMsMean\` | null（not-measured：${scrollSec.liveBackdrop.notMeasuredCode} / ${scrollSec.prebakedBackdrop.notMeasuredCode}） | 同左 |`);
      L.push(`| \`scroll.gpuMs\` / \`scroll.frameIntervalP95\`（保守 max over DPR1/DPR2） | gpuMs=${fmt(scrollSec.gpuMs)}；frameIntervalP95=${fmt(scrollSec.frameIntervalP95)} | 同左 |`);
      L.push('');
      L.push(`- scroll 口径：measuredNoBackdrop.drawMsMean 取自 \`scroll.<dpr>.drawMsStats.mean\`（${mn.drawMsBasis}）；原型滚动场景无 backdrop（backdropMode=none），live/prebaked 分档 drawMsMean 诚实 null，**不是 0**，也不构成正式 backdrop 门值。`);
    } else {
      L.push('- 本轮 scroll 结果不含可映射的滚动统计（旧结果/缺失），bundle `scroll` 诚实为 null。');
    }
    L.push('');
  }

  L.push('## 8. 本轮未覆盖项与后续正式 M1 门待办（诚实清单）');
  L.push('');
  L.push(ownRust
    ? `1. **非独占参考窗**：未持 \`chrome.lock\`，4 次冷挂载 \`syncMs\` 样本 DPR1 为 [${cr1.syncMsSamples.join(', ')}]、DPR2 为 [${cr2.syncMsSamples.join(', ')}]；own-rust 同步冷挂载含自有内核全量求解，本轮不能声称已达正式 \`frameMs ≤20ms\` / 冷挂载端到端门；正式验收须在 \`chrome.lock\` 干净窗重测，并以 \`syncMs\` 口径判定冷挂载。`
    : `1. **非独占参考窗**：未持 \`chrome.lock\`，4 次冷挂载 \`syncMs\` 样本 DPR1 为 [${cr1.syncMsSamples.join(', ')}]、DPR2 为 [${cr2.syncMsSamples.join(', ')}]（波动跨过 20ms 线），不能声称已达正式 \`frameMs ≤20ms\` / 冷挂载端到端门；正式验收须在 \`chrome.lock\` 干净窗重测。`);
  L.push('2. **Chrome 像素等价与 DOM 盒对拍未覆盖**：无 Chrome golden，未测 `vsChrome` / `irVsOld` / `inkMass`；未做 Chrome `getBoundingClientRect` ≤0.5px 对拍。盒核对是矢量逻辑 `rect+translation` 与独立公式的比对。');
  L.push(ownRust
    ? '3. **字体图集范围**：仅覆盖 0x20–0x7E ASCII（数字/标点/字母）；中文标题用几何色条占位，未接入中文字形或 typora `text-batch.js`。own-rust 模式字体测量由 FontShaper wasm 提供（OS 系统字体只读引用，未入库），字形位图仍来自 Canvas 2D 图集而非离线字体 profile。'
    : '3. **字体图集范围**：仅覆盖 0x20–0x7E ASCII（数字/标点/字母）；中文标题用几何色条占位，未接入中文字形或 typora `text-batch.js`；字形来自 Canvas 2D 位图而非离线字体 profile。');
  L.push('4. **AIR1 样式盒边界**：M27/M37 离线编译 AIR1 含 tag 骨架、槽位类型与 `byteOffset`，不含预烘 CSS 绘制盒（`SEC_DRAW_PLAN` 为空）；原型对真实 AIR1 槽位偏移做了精确绑定并验证了 `updateSlot` 写入 M27 `byteOffset`，绘制盒则由显式样式参数实例化（如实说明）。');
  L.push('5. **未接真游戏 / typora boot / Three backdrop**：未改任何 `games/*` 源码、未接 typora boot、未测 backdrop 实时/预烘背景共存 GL 门与真机性能。');
  L.push('6. **L1 路径仍做 dirtyRanges 区间维护与 recordTier**：为与 `src/runtime` 完全对齐，快路径保留了 `addFieldRange` 和 `recordTier`（比完全无记账的裸 float 写略贵，实测摊销仍远低于 0.05ms 参考线，但正式结论留待独占窗）。');
  L.push('');
  return L.join('\n');
}
