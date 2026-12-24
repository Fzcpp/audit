#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { startStaticServer } from './static-server.mjs';
import {
  extractSfntFace,
  verifyCodePointCoverage,
  collectSceneCodePoints,
} from './slot-geometry.mjs';
import {
  computeInkMass,
  computeInkShift,
  computePaintBlob,
  evaluateGolden,
  resolveThresholds,
} from '../golden-compare/compare-metrics.mjs';
import { computeIrVsOld } from '../pixel-gates/metrics.mjs';
import { evaluateTextPixelGateResult, summarizeGateMetrics, summarizeSlotAdmission } from './slot-geometry.mjs';
import { SCENE_DEFINITIONS, STAGE_SIZE } from './slot-geometry.mjs';

export function resolveRunnerDependencies(auditRoot) {
  const candidates = [];
  if (process.env.NODE_PATH) {
    for (const part of process.env.NODE_PATH.split(path.delimiter)) {
      if (part) candidates.push(path.join(part, '__resolver__.js'));
    }
  }
  candidates.push('/opt/audit-runner-tools/node_modules/__resolver__.js');
  candidates.push(path.join(auditRoot, 'package.json'));
  const errs = [];
  for (const anchor of candidates) {
    try {
      const req = createRequire(anchor);
      const playwright = req('playwright');
      const { PNG } = req('pngjs');
      const pmMod = req('pixelmatch');
      const pixelmatch = typeof pmMod === 'function' ? pmMod : pmMod.default;
      let pixelmatchSourcePath = null;
      try { pixelmatchSourcePath = req.resolve('pixelmatch'); } catch { /* fallback below */ }
      return {
        chromium: playwright.chromium,
        PNG,
        pixelmatch,
        pixelmatchSourcePath,
        versions: {
          playwright: req('playwright/package.json').version,
          pngjs: req('pngjs/package.json').version,
          pixelmatch: req('pixelmatch/package.json').version,
        },
        resolvedFrom: anchor,
      };
    } catch (err) {
      errs.push(`${anchor}: ${err.message}`);
    }
  }
  throw new Error(`cannot resolve playwright/pngjs/pixelmatch:\n${errs.join('\n')}`);
}

function normalizeLf(s) {
  return String(s).replace(/\r\n?/g, '\n');
}

function writeJsonLf(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, normalizeLf(`${JSON.stringify(obj, null, 2)}\n`), 'utf8');
}

function encodePngUnderLimit(PNG, width, height, rgba, maxBytes = 190 * 1024) {
  for (const colorType of [2, 0, 4]) {
    const png = new PNG({ width, height });
    if (colorType === 2) {
      png.data.set(rgba);
      const buf = PNG.sync.write(png, { colorType: 2 });
      if (buf.length <= maxBytes) return { buffer: buf, colorType };
    } else if (colorType === 0) {
      const gray = new PNG({ width, height, colorType: 0 });
      gray.data = Buffer.alloc(width * height);
      for (let i = 0, p = 0; i < width * height; i += 1, p += 4) {
        gray.data[i] = Math.round(0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]);
      }
      const buf = PNG.sync.write(gray, { colorType: 0 });
      if (buf.length <= maxBytes) return { buffer: buf, colorType: 0 };
    }
  }
  const png = new PNG({ width, height });
  png.data.set(rgba);
  return { buffer: PNG.sync.write(png, { colorType: 2 }), colorType: 2 };
}

function buildDiffHighlightPng(width, height, actualData, expectedData) {
  const out = new Uint8Array(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i += 1, p += 4) {
    const d = Math.max(
      Math.abs(actualData[p] - expectedData[p]),
      Math.abs(actualData[p + 1] - expectedData[p + 1]),
      Math.abs(actualData[p + 2] - expectedData[p + 2]),
    );
    if (d > 32) {
      out[p] = 230;
      out[p + 1] = 30;
      out[p + 2] = 40;
      out[p + 3] = 255;
    } else {
      const lum = Math.round((expectedData[p] + expectedData[p + 1] + expectedData[p + 2]) / 3);
      out[p] = lum;
      out[p + 1] = lum;
      out[p + 2] = lum;
      out[p + 3] = 255;
    }
  }
  return out;
}

export async function runLocalBrowser(options = {}) {
  const toolDir = path.dirname(fileURLToPath(import.meta.url));
  const auditRoot = path.resolve(toolDir, '..', '..');
  const reportDir = path.resolve(options.reportDir || path.join(auditRoot, 'reports', 'text-pixel-gate'));
  const screenshotDir = path.join(reportDir, 'screenshots');
  fs.mkdirSync(screenshotDir, { recursive: true });

  const deps = resolveRunnerDependencies(auditRoot);
  const { chromium, PNG, pixelmatch, versions } = deps;

  const fontsDirSpec = [
    {
      key: 'noto-regular',
      ttcPath: '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
      faceIndex: 2,
      expectedFamily: 'Noto Sans CJK SC',
      weight: 400,
      license: 'SIL Open Font License 1.1 (fonts-noto-cjk, /usr/share/doc/fonts-noto-cjk/copyright)',
    },
    {
      key: 'noto-bold',
      ttcPath: '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc',
      faceIndex: 2,
      expectedFamily: 'Noto Sans CJK SC',
      weight: 700,
      license: 'SIL Open Font License 1.1 (fonts-noto-cjk, /usr/share/doc/fonts-noto-cjk/copyright)',
    },
  ];

  const virtualFiles = new Map();
  const fontMeta = [];
  const fontCoverageChecks = [];
  const allSceneCps = collectSceneCodePoints(SCENE_DEFINITIONS);

  for (const f of fontsDirSpec) {
    const ttcBytes = new Uint8Array(fs.readFileSync(f.ttcPath));
    const extracted = extractSfntFace(ttcBytes, f.faceIndex);
    const cov = verifyCodePointCoverage(extracted.bytes, allSceneCps);
    fontCoverageChecks.push({ fontKey: f.key, ...cov });
    const urlPath = `/__fonts__/${f.key === 'noto-regular' ? 'noto-sc-regular' : 'noto-sc-bold'}.otf`;
    virtualFiles.set(urlPath, { body: Buffer.from(extracted.bytes), contentType: 'font/otf' });
    fontMeta.push({
      fontKey: f.key,
      sourceSystemFile: f.ttcPath,
      sourceTtcFaceIndex: f.faceIndex,
      sourceTtcFaceFamily: f.expectedFamily,
      extractedSfntFaceIndex: 0,
      fontWeight: f.weight,
      fontFamilyCss: 'GateNotoSC',
      bytesInMemoryOnly: extracted.bytes.byteLength,
      writtenToRepoDisk: false,
      license: f.license,
      cmapCoverageOk: cov.ok,
      cmapMissingCodePoints: cov.missing.map((cp) => ({ cp, hex: `U+${cp.toString(16).toUpperCase()}` })),
    });
  }

  const wasmPath = path.join(auditRoot, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');
  virtualFiles.set('/__gate__/audit_font_shaper.wasm', { body: fs.readFileSync(wasmPath), contentType: 'application/wasm' });

  let pmSource = fs.readFileSync(deps.pixelmatchSourcePath, 'utf8');
  if (!pmSource.includes('module.exports')) throw new Error('unexpected pixelmatch source without module.exports');
  pmSource = `'use strict';\nconst module = { exports: {} };\n${pmSource}\nwindow.pixelmatch = module.exports;\n`;
  virtualFiles.set('/__gate__/pixelmatch.js', { body: Buffer.from(pmSource, 'utf8'), contentType: 'text/javascript; charset=utf-8' });

  const mounts = {
    '/tools/text-pixel-gate/': toolDir,
    '/prototypes/text-batch/': path.join(auditRoot, 'prototypes', 'text-batch'),
    '/src/': path.join(auditRoot, 'src'),
    '/tools/golden-compare/': path.join(auditRoot, 'tools', 'golden-compare'),
    '/tools/pixel-gates/': path.join(auditRoot, 'tools', 'pixel-gates'),
  };
  virtualFiles.set('/', { body: fs.readFileSync(path.join(toolDir, 'index.html')), contentType: 'text/html; charset=utf-8' });
  virtualFiles.set('/index.html', { body: fs.readFileSync(path.join(toolDir, 'index.html')), contentType: 'text/html; charset=utf-8' });

  const server = await startStaticServer(mounts, { virtualFiles });
  let browser = null;
  const startedAt = new Date().toISOString();
  const executablePath = options.executablePath
    || process.env.M90_CHROMIUM_EXECUTABLE
    || '/opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome';
  const chromiumArgs = ['--no-sandbox'];

  const result = {
    mission: 'M90',
    title: 'Remote Linux Chromium text L1 ink and inkMass pixel gate',
    environmentLabel: '腾讯云 Linux Chromium 固定像素参考环境（/usr/local/bin/audit-with-browser-lock 串行浏览器锁内执行；非 M1 全链路组装正式达标窗）',
    startedAt,
    finishedAt: null,
    runtime: {
      nodeVersion: process.version,
      os: `${os.type()} ${os.release()} ${os.arch()}`,
      cpuModel: os.cpus()[0] ? os.cpus()[0].model : null,
      cpuCount: os.cpus().length,
      executablePath,
      chromiumArgs,
      versions,
      chromiumVersion: null,
      resolvedFrom: deps.resolvedFrom,
    },
    fonts: fontMeta,
    fontCoverageChecks,
    thresholds: null,
    officialThresholdSource: {
      module: 'audit/tools/golden-compare/compare-metrics.mjs',
      constantName: 'GOLDEN_THRESHOLDS',
      values: { paintMax: 0.005, blobMax: 16, inkMax: 0.5, inkMassMax: 0.15, boxTolerancePx: 0.5 },
      pixelOptions: { blobDelta: 32, edgeGradientDelta: 8, pixelmatchThreshold: 0.12 },
      typoraReference: 'typora c8b2f04 tools/conformance-typora.mjs:40-44, tools/render-golden.mjs:245-439',
    },
    method: {
      armA: 'Chrome native DOM text rendered with FontFace loading the exact extracted Noto Sans CJK SC OTF bytes; textRects/lines/baseline collected using official golden.mjs algorithms; converted to device-pixel coords (x*dpr) for official computeInkShift/computeInkMass/computePaintBlob/evaluateGolden.',
      armB: 'Prebaked offscreen Canvas white glyph masks at exact device pixel grid (fillText of the same FontFace font at fontPx*dpr device-px size on identity transform, integer-pixel crop UVs, NEAREST 1:1 sampling), advances & kerning from M72 FontShaper wasm on the exact same extracted OTF bytes, packing via src/text-pack/l1-text-slot.mjs (L1TextSlotPacker -> 128B TexInstance), drawn by inline instanced-batch helper renderL1Webgl() that reuses M58 TextBatchRenderer shader/attribute layout and instrumentWebGl counters (gl.drawArraysInstanced). L1 updates only call packer.update + bufferSubData of dirty byte ranges.',
      comparisonsPerScenario: [
        'initialL1_vs_chromeInitial (cold L1 initial vs Chrome initial DOM)',
        'l1Updated_vs_chromeUpdated (L1 text update vs Chrome DOM updated to target)',
        'coldL1Target_vs_chromeUpdated (cold-mounted L1 directly at target vs Chrome DOM updated to target)',
      ],
      internalSelfConsistency: 'irVsOld (computeIrVsOld from tools/pixel-gates/metrics.mjs): L1-updated-to-target canvas vs cold-mounted-L1-at-target canvas, plus Chrome-updated DOM vs L1-updated where applicable',
      textRectsPolicy: 'mode="golden" with real non-empty textRects in every scenario; evaluateTextPixelGateResult also hard-fails on empty textRects (avoids M57 ink-always-0 trap)',
      dpr2Conversion: 'All CSS coordinates (textRects, line.x, line.width, line.baseline, style.fontSize) multiplied by dpr before passing to computeInkShift/computeInkMass/computePaintBlob, because official golden files are captured at deviceScaleFactor=1 where CSS px == device px.',
    },
    perDpr: {},
    negativeControls: {},
    measureTextBurst: {},
    summary: null,
    pageErrors: [],
    consoleErrors: [],
  };

  const savePng = (relPath, width, height, rgba) => {
    const abs = path.join(reportDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const enc = encodePngUnderLimit(PNG, width, height, rgba, 185 * 1024);
    fs.writeFileSync(abs, enc.buffer);
    return { path: relPath.split(path.sep).join('/'), bytes: enc.buffer.length, colorType: enc.colorType };
  };

  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: fs.existsSync(executablePath) ? executablePath : undefined,
      args: chromiumArgs,
    });
    result.runtime.chromiumVersion = browser.version();

    const readPngBuffer = async (page) => {
      const buf = await page.locator('#stage').screenshot({ type: 'png', animations: 'disabled', timeout: 30000 });
      const png = PNG.sync.read(buf);
      const expectedW = Math.round(STAGE_SIZE.width * currentDpr);
      const expectedH = Math.round(STAGE_SIZE.height * currentDpr);
      if (png.width !== expectedW || png.height !== expectedH) {
        throw new Error(`screenshot size mismatch: got ${png.width}x${png.height}, expected ${expectedW}x${expectedH}`);
      }
      return { width: png.width, height: png.height, data: png.data };
    };

    let currentDpr = 1;
    const negativeControlsForDpr = {};

    for (const dpr of [1, 2]) {
      currentDpr = dpr;
      const dprLabel = `dpr${dpr}`;
      console.error(`[m90] === running DPR=${dpr} ===`);
      const ctx = await browser.newContext({
        viewport: { width: STAGE_SIZE.width, height: STAGE_SIZE.height },
        deviceScaleFactor: dpr,
        serviceWorkers: 'block',
      });
      try {
        await ctx.route('**/*', (route) => {
          const u = route.request().url();
          if (u.startsWith(server.origin) || u.startsWith('data:') || u.startsWith('blob:')) route.continue();
          else route.abort();
        });
        const page = await ctx.newPage();
        const localPageErrors = [];
        const localConsoleErrors = [];
        page.on('pageerror', (err) => {
          const s = String(err && err.stack ? err.stack : err);
          localPageErrors.push(s);
          result.pageErrors.push(`[dpr=${dpr}] ${s}`);
        });
        page.on('console', (msg) => {
          if (msg.type() === 'error') {
            localConsoleErrors.push(msg.text());
            result.consoleErrors.push(`[dpr=${dpr}] ${msg.text()}`);
          }
        });
        page.on('response', (resp) => {
          if (resp.status() >= 400) {
            localConsoleErrors.push(`HTTP ${resp.status()} ${resp.url()}`);
          }
        });

        await page.goto(`${server.origin}/index.html`, { waitUntil: 'load' });
        try {
          await page.waitForFunction(() => Boolean(window.__textPixelGateReady && window.__textPixelGate), null, { timeout: 20000 });
        } catch (waitErr) {
          throw new Error(`page init timeout: ${waitErr.message}\npageErrors=${JSON.stringify(localPageErrors)}\nconsoleErrors=${JSON.stringify(localConsoleErrors)}`);
        }
        const setupInfo = await page.evaluate((d) => window.__textPixelGate.setupForDpr(d), dpr);
        console.error(`[m90] dpr=${dpr} setup complete, dpr=${setupInfo.windowDevicePixelRatio}, backing=${setupInfo.canvasBacking.width}x${setupInfo.canvasBacking.height}`);

        const shaperDomChecks = await page.evaluate(() => [
          window.__textPixelGate.computeDomVsFontShaperWidths('EPIC 传奇卡牌 12'),
          window.__textPixelGate.computeDomVsFontShaperWidths('3:00'),
          window.__textPixelGate.computeDomVsFontShaperWidths('圣水 8/10'),
        ]);

        const scenarios = {};
        const scenariosPngRefs = {};
        const l1MeasureSnapshots = [];

        for (const sc of SCENE_DEFINITIONS) {
          // 1. Chrome initial DOM
          const domInitMeta = await page.evaluate(([id, ph]) => window.__textPixelGate.renderChromeScene(id, ph), [sc.id, 'initial']);
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
          const chromeInitialPng = await readPngBuffer(page);

          // 2. Chrome target DOM
          const domTargetMeta = await page.evaluate(([id, ph]) => window.__textPixelGate.renderChromeScene(id, ph), [sc.id, 'target']);
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
          const chromeTargetPng = await readPngBuffer(page);

          // 3. Cold L1 at initial
          await page.evaluate(([id, ph]) => window.__textPixelGate.mountL1Cold(id, ph), [sc.id, 'initial']);
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
          const coldInitialL1Png = await readPngBuffer(page);

          // 4. L1 update initial -> target
          const updateInfo = await page.evaluate((texts) => window.__textPixelGate.updateL1SlotsTo(texts), sc.target);
          const l1UpdatedTargetPng = await readPngBuffer(page);
          const l1UpdatedBoxes = await page.evaluate(([id, ph]) => window.__textPixelGate.buildCandidateBoxesForScene(id, ph), [sc.id, 'target']);

          // 5. Fresh cold L1 directly at target
          const coldTargetInfo = await page.evaluate(([id, ph]) => window.__textPixelGate.mountL1Cold(id, ph), [sc.id, 'target']);
          const coldTargetL1Png = await readPngBuffer(page);

          const boxesInitial = await page.evaluate(([id, ph]) => window.__textPixelGate.buildCandidateBoxesForScene(id, ph), [sc.id, 'initial']);
          const runCmp = (ref, act, golden, boxes, label) => {
            const evaled = evaluateGolden({
              golden,
              referencePng: ref,
              actualPng: act,
              candidateBoxes: boxes || null,
              pixelmatch,
              text: true,
              mode: 'golden',
              requireBoxes: Boolean(boxes),
              errors: [],
            });
            const thresholds = resolveThresholds({});
            const textRectsCount = golden.nodes.reduce((acc, n) => acc + (n.textRects ? n.textRects.length : 0), 0);
            const gateCheck = evaluateTextPixelGateResult(evaled, { textRectsCount, thresholds });
            return {
              summary: summarizeGateMetrics(evaled, gateCheck, {
                label,
                thresholds,
                maxBoxDeltaPx: evaled.metrics.maxBoxDeltaPx,
                boxPass: evaled.boxes ? evaled.boxes.pass : null,
                rectsMismatch: evaled.metrics.rects,
                textMismatch: evaled.metrics.text,
              }),
              raw: {
                pass: evaled.pass,
                reasons: evaled.reasons,
                warnings: evaled.warnings,
                thresholds: evaled.thresholds,
                legacyExposure: evaled.legacyExposure,
                inkSamples: evaled.inkDetail ? evaled.inkDetail.samples : [],
                inkMassRows: evaled.inkMassDetail ? evaled.inkMassDetail.rows : [],
                boxes: evaled.boxes ? {
                  maxDeltaExact: evaled.boxes.maxDeltaExact,
                  mismatches: evaled.boxes.mismatches,
                  textMismatches: evaled.boxes.textMismatches,
                  pass: evaled.boxes.pass,
                } : null,
              },
            };
          };

          const comparisons = {
            initialL1VsChromeInitial: runCmp(chromeInitialPng, coldInitialL1Png, domInitMeta.goldenDevice, boxesInitial, 'initialL1.vsChromeInitial'),
            l1UpdatedVsChromeUpdated: runCmp(chromeTargetPng, l1UpdatedTargetPng, domTargetMeta.goldenDevice, l1UpdatedBoxes, 'l1Updated.vsChromeUpdated'),
            coldTargetVsChromeUpdated: runCmp(chromeTargetPng, coldTargetL1Png, domTargetMeta.goldenDevice, l1UpdatedBoxes, 'coldL1Target.vsChromeUpdated'),
            emptyTextRectsTrapDemo: (() => {
              const withoutRects = { ...domTargetMeta.goldenDevice, nodes: domTargetMeta.goldenDevice.nodes.map((n) => ({ ...n, textRects: [] })) };
              const inkDefaultMode = computeInkShift(withoutRects.nodes, l1UpdatedTargetPng, { referencePng: chromeTargetPng, text: true });
              return {
                shiftWorstWhenTextRectsEmpty: inkDefaultMode.shiftWorst,
                inkFieldWhenTextRectsEmpty: inkDefaultMode.ink,
                samplesLengthWhenTextRectsEmpty: inkDefaultMode.samples.length,
              };
            })(),
          };

          const irVsOldL1UpdateVsColdTarget = computeIrVsOld(l1UpdatedTargetPng, coldTargetL1Png, { maxSamples: 16 });
          const irVsOldColdInitVsColdTargetSameInit = computeIrVsOld(coldInitialL1Png, coldInitialL1Png, { maxSamples: 16 });

          const compactGoldenDeviceNodes = (g) => ({
            coordinateSpace: g.coordinateSpace,
            nodes: g.nodes.map((n) => ({
              path: n.path,
              textRects: (n.textRects || []).map((r) => r.slice()),
              lines: (n.lines || []).map((l) => ({ text: l.text, x: l.x, width: l.width, baseline: l.baseline })),
              style: { fontSize: n.style.fontSize, opacity: n.style.opacity },
            })),
          });
          const admission = summarizeSlotAdmission(updateInfo);
          const scenarioPureL1Pass = admission.allPureL1Admitted
            && Boolean(updateInfo.pureL1SlotsPass)
            && comparisons.initialL1VsChromeInitial.summary.pass
            && comparisons.l1UpdatedVsChromeUpdated.summary.pass
            && comparisons.coldTargetVsChromeUpdated.summary.pass;

          scenarios[sc.id] = {
            id: sc.id,
            title: sc.title,
            initialTexts: sc.initial,
            targetTexts: sc.target,
            pureL1Pass: scenarioPureL1Pass,
            pureL1Admission: {
              ...admission,
              allSlotsTier1AndNoNeedsLayout: admission.allPureL1Admitted,
              pureL1SlotsPass: updateInfo.pureL1SlotsPass,
            },
            goldenDeviceTables: {
              initial: compactGoldenDeviceNodes(domInitMeta.goldenDevice),
              target: compactGoldenDeviceNodes(domTargetMeta.goldenDevice),
            },
            textRectsCounts: {
              chromeInitial: domInitMeta.goldenDevice.nodes.reduce((a, n) => a + n.textRects.length, 0),
              chromeTarget: domTargetMeta.goldenDevice.nodes.reduce((a, n) => a + n.textRects.length, 0),
            },
            cssLinesSample: domTargetMeta.cssGolden.nodes.map((n) => ({ path: n.path, lines: n.lines })),
            updateInfo: {
              drawCalls: updateInfo.drawCallsTotal,
              drawArraysInstanced: updateInfo.drawArraysInstanced,
              texSubImage2DCalls: updateInfo.texSubImage2DCalls,
              texImage2DCalls: updateInfo.texImage2DCalls,
              bufferSubDataCallsForPack: updateInfo.upload.bufferSubDataCalls,
              bytesUploadedForPack: updateInfo.upload.bytesUploaded,
              kernelStepsTotal: updateInfo.kernelStepsTotal,
              tierCounts: updateInfo.tierCounts,
              needsLayoutCount: updateInfo.needsLayoutCount,
              allPureL1Admitted: updateInfo.allPureL1Admitted,
              pureL1SlotsPass: updateInfo.pureL1SlotsPass,
              slots: updateInfo.results,
            },
            coldTargetMountInfo: {
              drawCalls: coldTargetInfo.drawCalls,
              slots: coldTargetInfo.slots,
            },
            comparisons,
            internalSelfConsistency: {
              irVsOldL1UpdateVsColdTarget: {
                deltaGt4Pixels: irVsOldL1UpdateVsColdTarget.diffGt4Pixels,
                maxDelta: irVsOldL1UpdateVsColdTarget.maxDelta,
                diffAnyPixels: irVsOldL1UpdateVsColdTarget.diffAnyPixels,
                pass: irVsOldL1UpdateVsColdTarget.pass,
              },
              irVsOldDeterminismSanity: {
                deltaGt4Pixels: irVsOldColdInitVsColdTargetSameInit.diffGt4Pixels,
                maxDelta: irVsOldColdInitVsColdTargetSameInit.maxDelta,
                pass: irVsOldColdInitVsColdTargetSameInit.pass,
              },
            },
            m57TrapDisclosure: comparisons.emptyTextRectsTrapDemo,
          };

          const imgFiles = {
            chromeTarget: savePng(`screenshots/${dprLabel}-${sc.id}-chrome-target.png`, chromeTargetPng.width, chromeTargetPng.height, chromeTargetPng.data),
            l1Updated: savePng(`screenshots/${dprLabel}-${sc.id}-l1-updated.png`, l1UpdatedTargetPng.width, l1UpdatedTargetPng.height, l1UpdatedTargetPng.data),
            diff: savePng(`screenshots/${dprLabel}-${sc.id}-diff.png`, chromeTargetPng.width, chromeTargetPng.height, buildDiffHighlightPng(chromeTargetPng.width, chromeTargetPng.height, l1UpdatedTargetPng.data, chromeTargetPng.data)),
          };
          for (const k of ['chromeTarget', 'l1Updated', 'diff']) {
            imgFiles[k].file = path.basename(imgFiles[k].path);
          }
          scenariosPngRefs[sc.id] = imgFiles;
        }

        // Negative controls (per DPR):
        // (a) Shift L1 target text by +2 CSS px -> computeInkShift must exceed 0.5 and gate must FAIL (proving ink is NOT always 0).
        // (b) Change text to wrong glyph (e.g. target '2:58' -> wrong '8:85' or swap char) -> ink/inkMass/blob must detect.
        await page.evaluate(() => window.__textPixelGate.mountL1Cold('timer-l1-step', 'initial'));
        const scTimer = SCENE_DEFINITIONS.find((s) => s.id === 'timer-l1-step');
        const timerTargetMeta = await page.evaluate(() => window.__textPixelGate.renderChromeScene('timer-l1-step', 'target'));
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const chromeTimerTargetPng = await readPngBuffer(page);

        await page.evaluate(() => window.__textPixelGate.mountL1Cold('timer-l1-step', 'target'));
        await page.evaluate(() => window.__textPixelGate.showL1Only());
        const cleanTargetPng = await readPngBuffer(page);

        // (a) Shift +2 CSS px in L1
        await page.evaluate((t) => window.__textPixelGate.updateL1SlotsTo(t, { perturbX: 2 }), scTimer.target);
        const shifted2pxPng = await readPngBuffer(page);
        const buildTimerCandidateBoxesFor = (texts) => ({
          nodes: timerTargetMeta.goldenDevice.nodes.map((n, idx) => ({
            path: n.path,
            layout: n.layout.slice(),
            lines: [{ text: texts[idx] !== undefined ? texts[idx] : n.text }],
          })),
        });
        const negEval = (act, label, candidateTexts = scTimer.target) => {
          const timerBoxes = buildTimerCandidateBoxesFor(candidateTexts);
          const evaled = evaluateGolden({
            golden: timerTargetMeta.goldenDevice,
            referencePng: chromeTimerTargetPng,
            actualPng: act,
            candidateBoxes: timerBoxes,
            pixelmatch,
            text: true,
            mode: 'golden',
            requireBoxes: true,
          });
          const gateCheck = evaluateTextPixelGateResult(evaled, {
            textRectsCount: timerTargetMeta.goldenDevice.nodes.reduce((a, n) => a + n.textRects.length, 0),
          });
          return {
            summary: summarizeGateMetrics(evaled, gateCheck, {
              label,
              candidateLinesText: candidateTexts.slice(),
              textMismatches: evaled.metrics.text,
            }),
            raw: evaled,
          };
        };
        const shift2pxResult = negEval(shifted2pxPng, 'negative.shift2px');
        savePng(`screenshots/${dprLabel}-negative-shift2px.png`, shifted2pxPng.width, shifted2pxPng.height, shifted2pxPng.data);
        savePng(`screenshots/${dprLabel}-negative-shift2px-diff.png`, shifted2pxPng.width, shifted2pxPng.height, buildDiffHighlightPng(shifted2pxPng.width, shifted2pxPng.height, shifted2pxPng.data, chromeTimerTargetPng.data));

        // (b) Wrong text missing trailing glyph ('2:5' instead of '2:58', realistic L1 truncation/drop bug)
        await page.evaluate(() => window.__textPixelGate.mountL1Cold('timer-l1-step', 'target'));
        const wrongText = ['2:5', scTimer.target[1]];
        await page.evaluate((t) => window.__textPixelGate.updateL1SlotsTo(t), wrongText);
        const wrongCharPng = await readPngBuffer(page);
        const wrongCharResult = negEval(wrongCharPng, 'negative.dropLastChar', wrongText);
        savePng(`screenshots/${dprLabel}-negative-wrong-char.png`, wrongCharPng.width, wrongCharPng.height, wrongCharPng.data);

        // (c) Diagnostic disclosure: same-density single digit swap ('8:58') inside textRects.
        // Official computePaintBlob unconditionally whitens textRects (+1px pad), so same-mass same-centroid
        // character swaps CAN pass official gates (paint=0, ink<0.5, inkMass<0.15). Report honestly.
        await page.evaluate(() => window.__textPixelGate.mountL1Cold('timer-l1-step', 'target'));
        await page.evaluate((t) => window.__textPixelGate.updateL1SlotsTo(t), ['8:58', scTimer.target[1]]);
        const swapPng = await readPngBuffer(page);
        const swapResult = negEval(swapPng, 'diagnostic.sameDensityDigitSwap', ['8:58', scTimer.target[1]]);
        savePng(`screenshots/${dprLabel}-negative-same-density-swap.png`, swapPng.width, swapPng.height, swapPng.data);

        const emptyTable = { ...timerTargetMeta.goldenDevice, nodes: timerTargetMeta.goldenDevice.nodes.map((n) => ({ ...n, textRects: [] })) };
        const inkFromEmpty = computeInkShift(emptyTable.nodes, shifted2pxPng, { referencePng: chromeTimerTargetPng, text: true });
        const inkFromReal = computeInkShift(timerTargetMeta.goldenDevice.nodes, shifted2pxPng, { referencePng: chromeTimerTargetPng, text: true });
        const m57TrapOnShifted = {
          inkWithEmptyRuntimeStyleTable: inkFromEmpty.ink,
          samplesWithEmptyTable: inkFromEmpty.samples.length,
          inkWithRealGoldenTextRects: inkFromReal.ink,
          samplesWithRealTable: inkFromReal.samples.length,
        };

        // Pure CPU metric verification on the exact same pixel buffers via imported compare-metrics functions in Node:
        const nodeDirectCrossCheck = {
          inkShiftOnShifted2px: computeInkShift(timerTargetMeta.goldenDevice, shifted2pxPng, { referencePng: chromeTimerTargetPng, text: true }),
          inkMassOnWrongChar: computeInkMass(timerTargetMeta.goldenDevice, wrongCharPng, chromeTimerTargetPng, { text: true }),
          paintBlobOnShifted2px: computePaintBlob(shifted2pxPng, chromeTimerTargetPng, { pixelmatch, golden: timerTargetMeta.goldenDevice }),
        };

        negativeControlsForDpr[dprLabel] = {
          shift2px: {
            summary: shift2pxResult.summary,
            passGateAfterInjection: shift2pxResult.summary.pass,
            rejected: !shift2pxResult.summary.pass,
            inkExceeds05: shift2pxResult.summary.ink > 0.5,
          },
          wrongChar: {
            textUsed: '2:5 (missing last character of 2:58)',
            summary: wrongCharResult.summary,
            passGateAfterInjection: wrongCharResult.summary.pass,
            rejected: !wrongCharResult.summary.pass,
            textMismatches: wrongCharResult.raw.boxes ? wrongCharResult.raw.boxes.textMismatches : null,
          },
          sameDensityDigitSwapDisclosure: {
            textUsed: '8:58 (same-footprint digit swap of 2:58 inside textRects)',
            summary: swapResult.summary,
            passGateAfterInjection: swapResult.summary.pass,
            officialMaskingExplanation: 'Official computePaintBlob unconditionally whitens node.textRects (+1px pad) before pixelmatch/blob. Therefore substitutions inside textRects are evaluated by ink and inkMass, not paint. If replacement glyphs have nearly identical stroke mass and centroid, official gates legitimately pass it; this is disclosed, not counted as a rejection failure.',
          },
          m57EmptyTextRectsBlindnessProof: m57TrapOnShifted,
          nodeDirectCrossCheck: {
            shift2pxInk: nodeDirectCrossCheck.inkShiftOnShifted2px.ink,
            shift2pxInkPass: nodeDirectCrossCheck.inkShiftOnShifted2px.pass,
            shift2pxSamplesCount: nodeDirectCrossCheck.inkShiftOnShifted2px.samples.length,
            wrongCharInkMassWorst: nodeDirectCrossCheck.inkMassOnWrongChar.inkMassWorst,
            wrongCharInkMassPass: nodeDirectCrossCheck.inkMassOnWrongChar.pass,
            shift2pxPaint: nodeDirectCrossCheck.paintBlobOnShifted2px.paint,
            shift2pxBlob: nodeDirectCrossCheck.paintBlobOnShifted2px.largest,
          },
          teethVerified: (
            !shift2pxResult.summary.pass
            && shift2pxResult.summary.ink > 0.5
            && !wrongCharResult.summary.pass
            && nodeDirectCrossCheck.inkShiftOnShifted2px.ink > 0.5
            && m57TrapOnShifted.samplesWithEmptyTable === 0
            && m57TrapOnShifted.samplesWithRealTable > 0
          ),
        };

        // 600-step L1 measureText burst on fixed-width numeric HUD slots.
        const burst = await page.evaluate(() => window.__textPixelGate.runL1MeasureTextBurst(600));

        result.perDpr[dprLabel] = {
          dpr,
          setupInfo,
          shaperVsDomWidthChecks: shaperDomChecks,
          pageErrors: localPageErrors,
          consoleErrors: localConsoleErrors,
          scenarios,
          scenarioImageFiles: scenariosPngRefs,
          l1MeasureTextBurst: burst,
        };
      } finally {
        await ctx.close();
      }
    }

    result.negativeControls = negativeControlsForDpr;
    result.thresholds = result.perDpr.dpr1
      ? result.perDpr.dpr1.scenarios['timer-l1-step'].comparisons.l1UpdatedVsChromeUpdated.raw.thresholds
      : null;
    if (!result.thresholds) {
      result.thresholds = { paintMax: 0.005, blobMax: 16, inkMax: 0.5, inkMassMax: 0.15, boxTolerancePx: 0.5 };
    }

    // Build aggregate summary table.
    const summaryRows = [];
    for (const sc of SCENE_DEFINITIONS) {
      const row = { id: sc.id, title: sc.title, byDpr: {} };
      for (const dpr of [1, 2]) {
        const s = result.perDpr[`dpr${dpr}`].scenarios[sc.id];
        const fmt = (x) => ({
          pass: x.summary.pass,
          ink: x.summary.ink,
          inkPass: x.summary.inkPass,
          inkMass: x.summary.inkMass,
          inkMassPass: x.summary.inkMassPass,
          paint: x.summary.paint,
          paintPass: x.summary.paintPass,
          blob: x.summary.blob,
          blobPass: x.summary.blobPass,
          maxBoxDeltaPx: x.summary.maxBoxDeltaPx,
          textRectsCount: x.summary.textRectsCount,
          evaluatedInkMassBands: x.summary.evaluatedInkMassBands,
          reasons: x.summary.reasons,
        });
        row.byDpr[`dpr${dpr}`] = {
          pureL1Pass: s.pureL1Pass,
          allSlotsTier1AndNoNeedsLayout: s.updateInfo.allPureL1Admitted,
          tierCounts: s.updateInfo.tierCounts,
          needsLayoutCount: s.updateInfo.needsLayoutCount,
          initialL1VsChromeInitial: fmt(s.comparisons.initialL1VsChromeInitial),
          l1UpdatedVsChromeUpdated: fmt(s.comparisons.l1UpdatedVsChromeUpdated),
          coldTargetVsChromeUpdated: fmt(s.comparisons.coldTargetVsChromeUpdated),
          irVsOldUpdateVsColdTarget: s.internalSelfConsistency.irVsOldL1UpdateVsColdTarget,
        };
      }
      row.pureL1PassBothDpr = Boolean(row.byDpr.dpr1.pureL1Pass && row.byDpr.dpr2.pureL1Pass);
      row.allScenariosGatePass = [1, 2].every((d) => {
        const r = row.byDpr[`dpr${d}`];
        return r.pureL1Pass
          && r.allSlotsTier1AndNoNeedsLayout
          && r.initialL1VsChromeInitial.pass
          && r.l1UpdatedVsChromeUpdated.pass
          && r.coldTargetVsChromeUpdated.pass;
      });
      summaryRows.push(row);
    }
    result.summary = {
      scenarioCount: summaryRows.length,
      allPureL1ScenariosAdmittedBothDpr: summaryRows.every((r) => r.pureL1PassBothDpr),
      allVsChromeTextGatesPassBothDpr: summaryRows.every((r) => r.allScenariosGatePass),
      negativeControlsAllTeethVerified: negativeControlsForDpr.dpr1.teethVerified && negativeControlsForDpr.dpr2.teethVerified,
      measureTextZeroInL1BothDpr: result.perDpr.dpr1.l1MeasureTextBurst.l1MeasureTextZeroPass && result.perDpr.dpr2.l1MeasureTextBurst.l1MeasureTextZeroPass,
      rows: summaryRows,
      nonExclusiveReferenceNote: result.environmentLabel,
    };
    result.finishedAt = new Date().toISOString();

    const jsonPath = path.join(reportDir, 'text-pixel-gate-results.json');
    writeJsonLf(jsonPath, result);
    console.error(`[m90] wrote ${jsonPath}`);
    return result;
  } finally {
    if (browser) {
      try { await browser.close(); } catch { /* best effort */ }
    }
    await server.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const outIdx = process.argv.indexOf('--report-dir');
  const reportDir = outIdx >= 0 ? process.argv[outIdx + 1] : undefined;
  runLocalBrowser({ reportDir }).then((res) => {
    console.log(JSON.stringify({ ok: true, summary: res.summary }, null, 2));
  }).catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  });
}
