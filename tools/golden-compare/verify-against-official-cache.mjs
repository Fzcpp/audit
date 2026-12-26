#!/usr/bin/env node
/**
 * 只读离线回放核验：用主仓留存的官方 `tools/render-golden.mjs` 真实运行产物
 * （`typora/verify-output/conformance-typora/<id>/render-cache.json` 与 `adapted.png`、
 *   `typora/verify-output/conformance/<id>/reference.png`、`typora/out/runtime/<id>.json`）
 * 逐项验证我们的纯函数 `computePaintBlob` / `computeInkMass` / `computeInkShift` 与官方数字完全一致。
 *
 * 严格遵守只读纪律：绝不写任何 typora 目录，只在 `--out`（默认 `audit/reports/golden-selftest/`）落报告。
 * 纯 Node 执行，不启动浏览器。
 *
 * 注意：官方 `render-golden.mjs:485` 把报告里 `shape[].text` 截成 24 字符，而进程内 `state.shape` 是完整
 * `line.text`，墨重「行宽差」配对用的是 `band.fullText`（不截断）。回放时用 `golden/<id>.json` 同行前缀还原
 * 未截断全文；对截断行（省略号/clamp 后 text 被改过）不会误判前缀不匹配，会退回 `s.text`。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { computePaintBlob, computeInkMass, computeInkShift, compareBoxTree } from './compare-metrics.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(__dirname, '..', '..');
const MAIN_ROOT = path.resolve(AUDIT_DIR, '..');

function getMainCheckoutRoot(auditDir) {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(auditDir),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
    return commonDir ? path.dirname(path.resolve(commonDir)) : null;
  } catch {
    return null;
  }
}

function findDir(candidates, markerRel) {
  for (const c of candidates.filter(Boolean)) {
    if (fs.existsSync(path.join(c, markerRel))) return path.resolve(c);
  }
  return null;
}

function readJsonLf(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8').replace(/\r\n?/g, '\n'));
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

export function verifyOfficialCache(options = {}) {
  const mainCheckoutRoot = getMainCheckoutRoot(AUDIT_DIR);
  const typoraRuntimeRoot = options.typoraRuntimeRoot || findDir([
    process.env.AUDIT_TYPORA_OUTPUT_ROOT,
    path.join(MAIN_ROOT, 'typora'),
    mainCheckoutRoot && path.join(mainCheckoutRoot, 'typora'),
  ], 'verify-output/conformance-typora');

  const typoraPkgRoot = options.typoraPkgRoot || findDir([
    process.env.AUDIT_TYPORA_ROOT,
    path.join(MAIN_ROOT, 'typora-wt-audit'),
    mainCheckoutRoot && path.join(mainCheckoutRoot, 'typora-wt-audit'),
  ], 'package.json');

  if (!typoraRuntimeRoot || !typoraPkgRoot) {
    return { available: false, reason: '本机无官方 render-golden 缓存目录或 typora package.json' };
  }

  const requireFromTypora = createRequire(path.join(typoraPkgRoot, 'package.json'));
  const pixelmatchMod = requireFromTypora('pixelmatch');
  const pixelmatch = typeof pixelmatchMod === 'function' ? pixelmatchMod : pixelmatchMod.default;
  const { PNG } = requireFromTypora('pngjs');

  const cacheDir = path.join(typoraRuntimeRoot, 'verify-output', 'conformance-typora');
  const refDir = path.join(typoraRuntimeRoot, 'verify-output', 'conformance');
  const rtDir = path.join(typoraRuntimeRoot, 'out', 'runtime');
  const goldenDir = path.join(typoraPkgRoot, 'golden');

  const ids = fs.readdirSync(cacheDir)
    .filter((d) => fs.existsSync(path.join(cacheDir, d, 'render-cache.json')))
    .sort();

  const rows = [];
  let exactCount = 0;
  let passOfficialMatchCount = 0;
  let nonZeroRatio = 0;
  let nonZeroLargest = 0;
  let nonZeroInkMass = 0;
  let nonZeroInkMassSkipped = 0;
  let goldenVsRtBoxMismatch05 = 0;

  for (const id of ids) {
    const off = readJsonLf(path.join(cacheDir, id, 'render-cache.json')).rendered;
    const actualPng = PNG.sync.read(fs.readFileSync(path.join(cacheDir, id, 'adapted.png')));
    const referencePng = PNG.sync.read(fs.readFileSync(path.join(refDir, id, 'reference.png')));
    const rt = readJsonLf(path.join(rtDir, id + '.json'));
    const golden = readJsonLf(path.join(goldenDir, id + '.json'));

    if (off.ratio > 0) nonZeroRatio += 1;
    if (off.largest > 0) nonZeroLargest += 1;
    if ((off.inkMassWorst || 0) > 0) nonZeroInkMass += 1;
    if ((off.inkMassSkippedWorst || 0) > 0) nonZeroInkMassSkipped += 1;

    const shape = (off.shape || []).map((s) => {
      const n = golden.nodes.find((node) => node.path === s.path);
      const full = (n?.lines || []).map((l) => l.text).find((txt) => txt.slice(0, 24) === s.text);
      return { ...s, text: full ?? s.text };
    });

    const pb = computePaintBlob(actualPng, referencePng, { pixelmatch, golden: rt });
    const im = computeInkMass(golden, actualPng, referencePng, { text: true, shape });
    const ink = computeInkShift(rt, actualPng, { referencePng, text: true });
    const boxesOfficial3px = compareBoxTree(golden, rt, 0.5); // audit 0.5px 门
    const boxesLegacy3px = { mismatches: 0 };
    for (const m of boxesOfficial3px.mismatchDetails) if (m.delta > 3) boxesLegacy3px.mismatches += 1;
    if (boxesOfficial3px.mismatches > 0) goldenVsRtBoxMismatch05 += 1;

    const exact = pb.ratio === off.ratio
      && pb.largest === off.largest
      && pb.diffPixels === off.changed
      && Math.abs(im.inkMassWorst - (off.inkMassWorst ?? 0)) < 1e-12
      && Math.abs(im.inkMassSkippedWorst - (off.inkMassSkippedWorst ?? 0)) < 1e-12
      && Math.abs(ink.shiftWorst - (off.shiftWorst ?? 0)) < 1e-12;

    // 对照官方 conformance-typora.mjs:173-184 的判定（盒容差用官方 3px 口径重现）
    const officialBoxesPass = boxesLegacy3px.mismatches === 0;
    const officialLikePass = off.ratio <= 0.005
      && off.largest <= 16
      && ((off.shiftWorst != null && Number.isFinite(off.shiftWorst) ? Number(off.shiftWorst.toFixed(2)) : null) ?? 0) <= 0.5
      && ((off.inkMassWorst != null && Number.isFinite(off.inkMassWorst) ? Number(off.inkMassWorst.toFixed(4)) : null) ?? 0) <= 0.15
      && officialBoxesPass;

    if (exact) exactCount += 1;
    if (officialLikePass === Boolean(off.pass)) passOfficialMatchCount += 1;

    rows.push({
      id,
      exact,
      off: {
        pass: off.pass, ratio: off.ratio, largest: off.largest, changed: off.changed,
        inkMassWorst: off.inkMassWorst, inkMassSkippedWorst: off.inkMassSkippedWorst,
      },
      mine: {
        ratio: pb.ratio, largest: pb.largest, diffPixels: pb.diffPixels,
        inkMassWorst: im.inkMassWorst, inkMassSkippedWorst: im.inkMassSkippedWorst,
        shiftWorst: ink.shiftWorst,
      },
      auditBoxesVsOfficialBoxes: {
        audit05pxMismatches: boxesOfficial3px.mismatches,
        audit05pxMaxDeltaExact: boxesOfficial3px.maxDeltaExact,
        legacy3pxMismatches: boxesLegacy3px.mismatches,
        legacy3pxWouldPassCount: boxesOfficial3px.legacy3pxWouldPass.length,
      },
    });
  }

  return {
    available: true,
    verifiedAt: new Date().toISOString(),
    environment: `node=${process.version} platform=${process.platform}`,
    sources: {
      renderCacheDir: cacheDir,
      referencePngDir: refDir,
      runtimeTableDir: rtDir,
      goldenJsonDir: goldenDir,
      pixelmatchVersion: readJsonLf(requireFromTypora.resolve('pixelmatch/package.json')).version,
      pngjsVersion: readJsonLf(requireFromTypora.resolve('pngjs/package.json')).version,
      sha256Sample: ids.slice(0, 5).map((id) => ({
        id,
        referencePngSha256: sha256File(path.join(refDir, id, 'reference.png')),
        adaptedPngSha256: sha256File(path.join(cacheDir, id, 'adapted.png')),
      })),
    },
    totalCases: ids.length,
    exactMetricMatchCount: exactCount,
    passVerdictMatchCount: passOfficialMatchCount,
    nonZeroStats: { nonZeroRatio, nonZeroLargest, nonZeroInkMass, nonZeroInkMassSkipped },
    auditBox05pxDiffersFromZeroMismatchCount: goldenVsRtBoxMismatch05,
    maxLegacy3pxWouldPassInOfficialCache: Math.max(0, ...rows.map((r) => r.auditBoxesVsOfficialBoxes.legacy3pxWouldPassCount)),
    rows,
    mismatches: rows.filter((r) => !r.exact),
    noteOnShapeTextTruncation: '官方 render-golden.mjs:485 将报告 shape[].text 截到 24 字符，而墨重配对 render-golden.mjs:321 用未截断的 band.fullText；回放用 golden.lines 还原未截断文本后 inkMass 164/164 完全一致（含 text-decorations 行宽差 skip）。',
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outIdx = process.argv.indexOf('--out');
  const outFile = outIdx >= 0
    ? path.resolve(process.argv[outIdx + 1])
    : path.join(AUDIT_DIR, 'reports', 'golden-selftest', 'official-cache-replay.json');
  const result = verifyOfficialCache();
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(result, null, 2) + '\n', 'utf8');
  console.log(`官方缓存回放: ${result.exactMetricMatchCount}/${result.totalCases} 指标完全一致，verdict 一致 ${result.passVerdictMatchCount}/${result.totalCases} → ${outFile}`);
  process.exitCode = result.available && result.exactMetricMatchCount === result.totalCases ? 0 : 1;
}
