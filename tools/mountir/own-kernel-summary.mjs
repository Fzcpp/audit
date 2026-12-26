// NODE-ONLY helper for M78 own-kernel + FontShaper integration summary (uses node:fs / node:path).
// Never import from prototypes/** or browser runtime — pure Node CLI and tests only.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { MountIRKernelBridge } from '../../prototypes/mountir/own-kernel-bridge.mjs';
import { createFontShaperTextProvider, createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import {
  createHudBundle,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';
import { createBattleHudTemplate, createHandCardTemplateWithSlots } from '../../prototypes/mountir/presets.mjs';
import { runMountIRE2EAssembly } from '../../prototypes/mountir/e2e-assembly.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_ROOT = path.resolve(__dirname, '..', '..');
export const OWN_KERNEL_WASM = path.join(AUDIT_ROOT, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
export const FONT_SHAPER_WASM = path.join(AUDIT_ROOT, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');
export const AIR1_FIXTURE_PATH = path.join(AUDIT_ROOT, 'reports', 'compiled-ir', 'bin', 'clash-royale.air1');

export function resolveSystemFont(fontPathOption) {
  if (fontPathOption) {
    // An explicitly requested font must exist; silently falling back to synthetic
    // advances would let pass=true hide that the requested shaping never ran.
    if (fs.existsSync(fontPathOption) && fs.statSync(fontPathOption).isFile()) return fontPathOption;
    throw new Error(`explicit font path not found (refusing silent fallback): ${fontPathOption}`);
  }
  const candidates = [
    process.env.AUDIT_TEST_FONT || '',
    'C:/Windows/Fonts/arial.ttf',
    'C:/Windows/Fonts/msyh.ttc',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

export function resolveBaselineWasm(baselineRoot) {
  // An explicitly requested root must contain the baseline wasm; falling through to
  // the env var or another candidate root would silently compare against a different
  // oracle than the one requested.
  if (baselineRoot) {
    const explicit = path.join(baselineRoot, 'layout-kernel', 'dist', 'layout_kernel.wasm');
    if (fs.existsSync(explicit) && fs.statSync(explicit).isFile()) return explicit;
    throw new Error(`explicit baseline root contains no layout-kernel/dist/layout_kernel.wasm (refusing silent fallback): ${baselineRoot}`);
  }
  const roots = [];
  if (process.env.AUDIT_TYPORA_ROOT) roots.push(process.env.AUDIT_TYPORA_ROOT);
  roots.push(path.resolve(AUDIT_ROOT, '..', 'typora-wt-audit'));
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(AUDIT_ROOT),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
    if (commonDir) roots.push(path.join(path.dirname(path.resolve(commonDir)), 'typora-wt-audit'));
  } catch { /* git unavailable: keep env + sibling candidates only */ }
  for (const r of roots) {
    const p = path.join(r, 'layout-kernel', 'dist', 'layout_kernel.wasm');
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeMixedBundle() {
  // battleHud + handCard bundle; make a non-isolated caption-like text node on battleHud via layoutOverrides
  return { bundleId: 'm78-own-kernel-mixed', templates: [createBattleHudTemplate(), createHandCardTemplateWithSlots()] };
}

export async function runOwnKernelSummary(options = {}) {
  const seedEarly = options.seed !== undefined ? options.seed : 20261224;
  // mulberry32 coerces via >>> 0, which would silently turn NaN/'abc' into seed 0.
  if (!Number.isInteger(seedEarly)) throw new Error(`seed must be an integer, got: ${String(seedEarly)}`);
  const kernelWasmBytes = fs.readFileSync(options.ownKernelWasmPath || OWN_KERNEL_WASM);
  const fontShaperWasmBytes = fs.readFileSync(options.fontShaperWasmPath || FONT_SHAPER_WASM);
  const sysFontPath = resolveSystemFont(options.fontPath);
  const baselineWasmPath = resolveBaselineWasm(options.baselineRoot);
  const baselineWasmBytes = baselineWasmPath ? fs.readFileSync(baselineWasmPath) : null;

  let textProvider;
  let fontSource;
  if (options.forceSynthetic || !sysFontPath) {
    textProvider = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
    fontSource = sysFontPath ? 'synthetic-forced' : 'synthetic-fallback-no-system-font';
  } else {
    textProvider = await createFontShaperTextProvider({ fontBytes: fs.readFileSync(sysFontPath), fontShaperWasmBytes, fontSizePx: 24 });
    fontSource = sysFontPath;
  }

  const seed = options.seed !== undefined ? options.seed : 20261224;
  const rand = mulberry32(seed);
  const summary = {
    schema: 'audit-mountir-own-kernel-check/1',
    mode: 'pure-node-webassembly',
    kernelMode: 'own-rust',
    browserLaunched: false,
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      ownKernelWasmPath: path.relative(AUDIT_ROOT, options.ownKernelWasmPath || OWN_KERNEL_WASM).replace(/\\/g, '/'),
      ownKernelWasmBytes: kernelWasmBytes.byteLength,
      fontShaperWasmBytes: fontShaperWasmBytes.byteLength,
      fontSource,
      baselineLk2WasmPath: baselineWasmPath || null,
    },
    bridgeScenarios: {},
    l1FixedWidth: {},
    negativeControls: {},
    l2NonFixedAndStructure: {},
    baselineLk2Comparison: null,
    random100StepSequence: {},
    disposeCleanup: {},
    e2eAssembly: null,
    gateClaims: null,
    pass: false,
  };

  // 1) Bridge full scenarios (block / flex / grid / text-wrap) + Clean Full + baseline LK2
  {
    const bridge = await MountIRKernelBridge.create({ wasmBytes: kernelWasmBytes, textProvider, baselineWasmBytes });
    try {
      const scenarios = [
        { name: 'block-padding-margin', nodes: [{ key: 'r', tag: 'div', style: { display: 'block', width: '400px', height: '260px', padding: '10px', margin: '15px', boxSizing: 'border-box' } }, { key: 'c1', parentKey: 'r', tag: 'div', style: { width: '50%', height: '40px' } }, { key: 'c2', parentKey: 'r', tag: 'div', style: { width: '120px', height: '30px', marginLeft: '8px' } }] },
        { name: 'flex-row-gap', nodes: [{ key: 'r', tag: 'div', style: { display: 'flex', width: '500px', height: '120px', columnGap: '12px', justifyContent: 'space-between', padding: '5px' } }, { key: 'c1', parentKey: 'r', tag: 'div', style: { width: '80px', height: '30px' } }, { key: 'c2', parentKey: 'r', tag: 'span', style: { fontSize: '16px', lineHeight: '20px' }, text: 'elixir value' }] },
        { name: 'grid-span-2', nodes: [{ key: 'g', tag: 'div', style: { display: 'grid', width: '400px', gridTemplateColumns: '100px 200px', columnGap: '12px', rowGap: '8px' } }, { key: 'a', parentKey: 'g', tag: 'div', style: { height: '30px' } }, { key: 'b', parentKey: 'g', tag: 'div', style: { height: '30px' } }, { key: 'c', parentKey: 'g', tag: 'div', style: { gridColumn: 'span 2', height: '20px' } }] },
      ];
      let cleanMax = 0;
      let lk2Max = null;
      for (let i = 0; i < scenarios.length; i += 1) {
        const sc = scenarios[i];
        const full = bridge.layoutFull(`sc-${i}`, sc.nodes, { viewport: { width: 800, height: 600, dpr: 1 } });
        const cmp = bridge.compareWithCleanFull(`sc-${i}`);
        cleanMax = Math.max(cleanMax, cmp.maxAbsDiffPx);
        let lk2Err = null;
        if (baselineWasmPath) {
          const lk = await bridge.compareOwnFullWithLk2(full);
          lk2Err = lk.maxAbsDiffPx;
          lk2Max = lk2Max === null ? lk.maxAbsDiffPx : Math.max(lk2Max, lk.maxAbsDiffPx);
        }
        summary.bridgeScenarios[sc.name] = { status: full.status, boxCount: full.boxCount, cleanFullMaxErrPx: cmp.maxAbsDiffPx, lk2MaxErrPx: lk2Err };
        bridge.dispose(`sc-${i}`);
      }
      summary.bridgeScenarios.overallCleanFullMaxErrPx = cleanMax;
      summary.bridgeScenarios.overallLk2MaxErrPx = lk2Max;
    } finally {
      bridge.disposeAll();
    }
  }

  // 2) Fixed-width L1 + negative controls on mountIR page API
  const page = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes,
    textProvider,
    baselineWasmBytes,
    ownKernelOptions: {
      layoutOverrides: {
        hud: {
          style: { display: 'flex', flexDirection: 'row', flexWrap: 'wrap', position: 'relative', width: '390px', height: 'auto', columnGap: '6px', rowGap: '4px' },
          nodes: {
            leftCrownText: { intrinsicWidthIsolation: false, textWidthMode: 'auto', style: { position: 'static', whiteSpace: 'nowrap', width: 'auto', flexShrink: '0' } },
            leftCrownPill: { style: { position: 'static', display: 'block', width: '80px', flexShrink: '1' } },
            rightCrownPill: { style: { position: 'static', display: 'block', width: '80px', flexShrink: '1' } },
          },
        },
      },
    },
  });
  await page.ready;
  const ctrl = page.ownKernelController;
  page.mountIR(makeMixedBundle(), buildHudInstances({ handCount: 5 }));
  const mountReport = ctrl.computeKernelBoxReport();

  {
    const c0 = ctrl.getKernelCounters();
    const timerPool = ['2:00', '1:59', '1:58', '1:57', '2:30', '0:09'];
    for (let i = 0; i < 200; i += 1) {
      page.updateSlot('hud', 'timer', timerPool[i % timerPool.length]);
      page.updateSlot('hud', 'elixirValue', String(i % 10));
      page.updateSlot('hand-0', 'cost', String(1 + (i % 9)));
    }
    const d = ctrl.kernelCounterDelta(c0);
    summary.l1FixedWidth = {
      slotUpdates: 600,
      l1AcceptedCount: ctrl.state.l1AcceptedCount,
      jsUpdateDeltaDelta: d.updateDeltaCalls,
      wasmAuditStepDelta: d.auditStepCalls,
      jsMountTreeDelta: d.mountTreeCalls,
      cleanFullAfterL1Ok: ctrl.computeKernelBoxReport().ok,
      mountKernelVsCleanFullMaxErrPx: mountReport.kernelVsCleanFull.maxAbsDiffPx,
    };
  }

  {
    ctrl.setL1Enabled(false);
    const c0 = ctrl.getKernelCounters();
    page.updateSlot('hud', 'timer', '2:59');
    const d1 = ctrl.kernelCounterDelta(c0);
    ctrl.setL1Enabled(true);

    // Negative control 2: drop fixed width constraint on hand-1 cost node via PUBLIC API only.
    page.applyLayoutPatch({ setNodeStyles: [{ componentKey: 'hand-1', nodeId: 'costText', style: { width: 'auto', whiteSpace: 'normal' } }] });
    const c1 = ctrl.getKernelCounters();
    const resB = page.updateSlot('hand-1', 'cost', '8');
    const d2 = ctrl.kernelCounterDelta(c1);
    const cleanAfterB = ctrl.computeKernelBoxReport().kernelVsCleanFull;

    // Restore fixed width + nowrap via PUBLIC API only -> L1 recovers.
    page.applyLayoutPatch({ setNodeStyles: [{ componentKey: 'hand-1', nodeId: 'costText', style: { width: '24px', whiteSpace: 'nowrap' } }] });
    const cRestore0 = ctrl.getKernelCounters();
    const resRestored = page.updateSlot('hand-1', 'cost', '7');
    const dRestore = ctrl.kernelCounterDelta(cRestore0);

    summary.negativeControls = {
      l1Disabled: { jsUpdateDeltaDelta: d1.updateDeltaCalls, wasmAuditStepDelta: d1.auditStepCalls },
      widthConstraintRemoved: {
        tier: resB.tier,
        kernelRoute: resB.kernelRoute,
        jsUpdateDeltaDelta: d2.updateDeltaCalls,
        wasmAuditStepDelta: d2.auditStepCalls,
        wasmAuditStepDeltaOnlyDelta: d2.auditStepDeltaCalls,
        cleanFullMaxErrPx: cleanAfterB.maxAbsDiffPx,
        cleanFullOk: cleanAfterB.ok,
      },
      widthConstraintRestored: {
        tier: resRestored.tier,
        jsUpdateDeltaDelta: dRestore.updateDeltaCalls,
        wasmAuditStepDelta: dRestore.auditStepCalls,
      },
    };
  }

  // 3) Non-fixed text width / wrap + flex squeeze + structure
  {
    const hWrap = createMountIRPageApi({
      kernelMode: 'own-rust',
      kernelWasmBytes,
      textProvider,
      baselineWasmBytes,
      ownKernelOptions: {
        layoutOverrides: {
          hud: {
            style: { display: 'flex', flexDirection: 'column', position: 'relative', width: '390px', height: 'auto', rowGap: '8px' },
            nodes: {
              timerText: { intrinsicWidthIsolation: false, textWidthMode: 'auto', style: { position: 'static', width: '140px', whiteSpace: 'normal', display: 'block', flexShrink: '0' } },
              leftCrownPill: { style: { position: 'static', display: 'block' } },
            },
          },
        },
      },
    });
    await hWrap.ready;
    hWrap.mountIR(createHudBundle(), [{ template: 'battleHud', key: 'hud', x: 0, y: 0 }]);
    const wCtrl = hWrap.ownKernelController;
    const hBefore = wCtrl.lastKernelResult.rects.get('hud::timerText').h;
    const sibBefore = wCtrl.lastKernelResult.rects.get('hud::leftCrownPill').y;
    const rText = hWrap.updateSlot('hud', 'timer', 'alpha beta gamma delta epsilon');
    const hAfter = wCtrl.lastKernelResult.rects.get('hud::timerText').h;
    const sibAfter = wCtrl.lastKernelResult.rects.get('hud::leftCrownPill').y;

    // Also test wrapping-driven flex squeeze on bridge vs LK2
    let squeezeLk2Err = null;
    let squeezeCleanErr = null;
    if (baselineWasmBytes) {
      const b = await MountIRKernelBridge.create({ wasmBytes: kernelWasmBytes, textProvider, baselineWasmBytes });
      try {
        b.layoutFull('sq', [{ key: 'row', tag: 'div', style: { display: 'flex', width: '320px', height: '64px', columnGap: '12px' } }, { key: 'lbl', parentKey: 'row', tag: 'span', style: { fontSize: '20px', lineHeight: '24px', flexShrink: '1' }, text: 'Hi' }, { key: 'bar', parentKey: 'row', tag: 'div', style: { width: '260px', height: '32px', flexShrink: '1' } }], { viewport: { width: 400, height: 200, dpr: 1 } });
        const prev = b.getTreeModel('sq');
        const r = await b.compareDeltaWithLk2Baseline('sq', { nodes: [{ key: 'lbl', text: 'hello flex brothers squeeze' }] }, { baseModel: prev });
        squeezeLk2Err = r.ownDeltaVsLk2.maxAbsDiffPx;
        squeezeCleanErr = r.ownDeltaVsCleanFull.maxAbsDiffPx;
      } finally {
        b.disposeAll();
      }
    }

    summary.l2NonFixedAndStructure = {
      textWrapHeightBeforePx: hBefore,
      textWrapHeightAfterPx: hAfter,
      siblingYBeforePx: sibBefore,
      siblingYAfterPx: sibAfter,
      l2KernelCalled: Boolean(rText.kernelCalled),
      l2UpdateDeltaDelta: rText.kernelUpdateDeltaDelta,
      l2AuditStepDelta: rText.kernelAuditStepDelta,
      l2KernelKind: rText.kernelResultKind,
      flexSqueezeCleanFullMaxErrPx: squeezeCleanErr,
      flexSqueezeLk2MaxErrPx: squeezeLk2Err,
      cleanFullWrapOk: wCtrl.computeKernelBoxReport().ok,
    };
    hWrap.ownKernelController.dispose();
  }

  // 4) 100-step random L1/L2 sequence on the first page (hand cards + timer HUD)
  {
    const totals = { steps: 0, l1Steps: 0, l2TextSteps: 0, structSteps: 0, l1KernelCallMax: 0, l2KernelCallMin: Infinity, maxCleanFullErrPx: 0, maxDrawPlanKernelErrPx: 0 };
    let extraId = 200;
    const words = ['go', 'push now', 'defend left lane', 'tower low', 'gg'];
    const timerPool = ['2:00', '1:59', '1:58', '0:45', '3:00'];
    for (let step = 0; step < 100; step += 1) {
      const c0 = ctrl.getKernelCounters();
      const p = rand();
      if (p < 0.55) {
        page.updateSlot('hud', 'timer', timerPool[Math.floor(rand() * timerPool.length)]);
        page.updateSlot('hud', 'elixirValue', String(Math.floor(rand() * 10)));
        const handKeys = ctrl.drawPlan.components.filter((c) => c.templateName === 'handCard').map((c) => c.key);
        if (handKeys.length > 0) page.updateSlot(handKeys[Math.floor(rand() * handKeys.length)], 'cost', String(1 + Math.floor(rand() * 9)));
        const d = ctrl.kernelCounterDelta(c0);
        const k = d.updateDeltaCalls + d.auditStepCalls + d.mountTreeCalls;
        totals.l1KernelCallMax = Math.max(totals.l1KernelCallMax, k);
        totals.l1Steps += 1;
      } else if (p < 0.76) {
        page.updateSlot('hud', 'leftCrowns', words[Math.floor(rand() * words.length)]);
        const d = ctrl.kernelCounterDelta(c0);
        const k = d.updateDeltaCalls + d.auditStepCalls;
        totals.l2KernelCallMin = Math.min(totals.l2KernelCallMin, k);
        totals.l2TextSteps += 1;
      } else if (p < 0.9) {
        page.applyLayoutPatch({ addComponents: [{ template: 'handCard', key: `dyn-${extraId++}`, x: 12 + (extraId % 5) * 72, y: 640 }] });
        totals.structSteps += 1;
      } else {
        const dyn = ctrl.drawPlan.components.filter((c) => c.key.startsWith('dyn-'));
        if (dyn.length > 0) page.applyLayoutPatch({ removeComponents: [dyn[Math.floor(rand() * dyn.length)].key] });
        else page.applyLayoutPatch({ addComponents: [{ template: 'handCard', key: `dyn-${extraId++}`, x: 20, y: 640 }] });
        totals.structSteps += 1;
      }
      const rep = ctrl.computeKernelBoxReport();
      totals.maxCleanFullErrPx = Math.max(totals.maxCleanFullErrPx, rep.kernelVsCleanFull.maxAbsDiffPx);
      totals.maxDrawPlanKernelErrPx = Math.max(totals.maxDrawPlanKernelErrPx, rep.drawPlanVsKernel.maxAbsDiffPx);
      totals.steps += 1;
    }
    summary.random100StepSequence = { seed, ...totals };
  }

  {
    let lk2FinalMax = null;
    if (baselineWasmBytes) {
      ctrl.bridge._lk2WasmBytes = ctrl.bridge._lk2WasmBytes || baselineWasmBytes;
      const lk = await ctrl.bridge.compareOwnFullWithLk2(ctrl.lastKernelResult);
      lk2FinalMax = lk.maxAbsDiffPx;
    }
    summary.baselineLk2Comparison = {
      baselinePresent: Boolean(baselineWasmBytes),
      bridgeScenariosMaxErrPx: summary.bridgeScenarios.overallLk2MaxErrPx,
      random100FinalMaxErrPx: lk2FinalMax,
    };

    const freeBefore = ctrl.bridge.snapshotCounters().auditSessionFreeCalls;
    ctrl.dispose();
    const freeAfter = ctrl.bridge.snapshotCounters().auditSessionFreeCalls;
    summary.disposeCleanup = {
      sessionDisposed: Boolean(ctrl.bridge.session._disposed),
      auditSessionFreeCallsDelta: freeAfter - freeBefore,
      hasMountedTreeAfterDispose: ctrl.bridge.hasTree(ctrl.treeKey),
    };
  }

  // 5) End-to-end assembly (own kernel + FontShaper/provider + M95 SoA render bridge + M98 fragment pipeline).
  // Pure Node WebAssembly only: never a browser windowValid / formal M1 milestone gate.
  {
    const air1Path = options.air1Path || AIR1_FIXTURE_PATH;
    const air1Bytes = options.air1Bytes || fs.readFileSync(air1Path);
    summary.e2eAssembly = await runMountIRE2EAssembly({
      ownKernelWasmBytes: kernelWasmBytes,
      textProvider,
      baselineWasmBytes,
      air1Bytes,
      viewportWidth: 800,
      viewportHeight: 900,
    });
    summary.gateClaims = {
      evidenceLevel: summary.e2eAssembly.evidence,
      browserWindowValid: false,
      formalM1MilestoneGate: false,
      remainingBrowserGates: summary.e2eAssembly.remainingBrowserGates,
    };
  }

  summary.pass = Boolean(
    summary.l1FixedWidth.l1AcceptedCount === 600
    && summary.l1FixedWidth.jsUpdateDeltaDelta === 0
    && summary.l1FixedWidth.wasmAuditStepDelta === 0
    && summary.l1FixedWidth.cleanFullAfterL1Ok
    && summary.negativeControls.l1Disabled.jsUpdateDeltaDelta > 0
    && summary.negativeControls.l1Disabled.wasmAuditStepDelta > 0
    && summary.negativeControls.widthConstraintRemoved.jsUpdateDeltaDelta > 0
    && summary.negativeControls.widthConstraintRemoved.wasmAuditStepDelta > 0
    && summary.negativeControls.widthConstraintRemoved.wasmAuditStepDeltaOnlyDelta > 0
    && summary.negativeControls.widthConstraintRemoved.tier === 2
    && summary.negativeControls.widthConstraintRemoved.cleanFullOk
    && summary.negativeControls.widthConstraintRemoved.cleanFullMaxErrPx <= 0.05
    && summary.negativeControls.widthConstraintRestored.tier === 1
    && summary.negativeControls.widthConstraintRestored.jsUpdateDeltaDelta === 0
    && summary.negativeControls.widthConstraintRestored.wasmAuditStepDelta === 0
    && summary.l2NonFixedAndStructure.textWrapHeightAfterPx > summary.l2NonFixedAndStructure.textWrapHeightBeforePx
    && summary.l2NonFixedAndStructure.siblingYAfterPx > summary.l2NonFixedAndStructure.siblingYBeforePx
    && summary.l2NonFixedAndStructure.l2UpdateDeltaDelta > 0
    && summary.l2NonFixedAndStructure.cleanFullWrapOk
    && summary.random100StepSequence.steps === 100
    && summary.random100StepSequence.l1KernelCallMax === 0
    && summary.random100StepSequence.l2KernelCallMin > 0
    && summary.random100StepSequence.maxCleanFullErrPx <= 0.05
    && summary.random100StepSequence.maxDrawPlanKernelErrPx <= 0.05
    && summary.bridgeScenarios.overallCleanFullMaxErrPx <= 0.05
    && summary.disposeCleanup.sessionDisposed
    && summary.disposeCleanup.auditSessionFreeCallsDelta >= 1
    && (!summary.baselineLk2Comparison.baselinePresent
      || (summary.baselineLk2Comparison.bridgeScenariosMaxErrPx <= 0.05 && summary.baselineLk2Comparison.random100FinalMaxErrPx <= 0.05))
    && summary.e2eAssembly.pass === true,
  );

  return summary;
}
