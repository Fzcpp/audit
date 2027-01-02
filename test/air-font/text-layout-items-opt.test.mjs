// M956 TEXTLAYOUTITEMS: output parity guard for the text-layout.mjs hot-path
// optimizations (MRU-skip memo get paths, hoisted reader method locals in
// buildItems, kerning-off loop skip). Every scenario is compared against the
// audit-tower-base baseline module loaded from `git show` into a temp file, on
// mixed CJK/Latin text, multi-line wrapping, fontSize/letterSpacing/textAlign
// variants and provider-call sequences. Pure Node; no browser or lock involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as optimized from '../../src/air-font/text-layout.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_REF = 'c81a1d15b6617b1847d35fb5689dc5777bcee964:src/air-font/text-layout.mjs';

function loadBaseline() {
  let source;
  try {
    source = execFileSync('git', ['show', BASELINE_REF], {
      cwd: REPO_ROOT,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString('utf8');
  } catch {
    return null;
  }
  const contractUrl = pathToFileURL(path.join(REPO_ROOT, 'src/air-contracts/style-contract.mjs')).href;
  const graphemeUrl = pathToFileURL(path.join(REPO_ROOT, 'src/air-font/grapheme-break.mjs')).href;
  const rewritten = source
    .replace(/from\s+'\.\.\/air-contracts\/style-contract\.mjs'/g, `from '${contractUrl}'`)
    .replace(/from\s+'\.\/grapheme-break\.mjs'/g, `from '${graphemeUrl}'`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm956-textlayout-'));
  const file = path.join(dir, 'text-layout-base.mjs');
  fs.writeFileSync(file, rewritten, 'utf8');
  return { dir, file };
}

const baselineLoad = loadBaseline();

async function loadBaselineModule(t) {
  if (!baselineLoad) {
    t.skip('git ref audit-tower-base not available in this checkout; baseline parity skipped');
    return null;
  }
  const mod = await import(pathToFileURL(baselineLoad.file).href);
  return mod;
}

test.after(() => {
  if (baselineLoad) fs.rmSync(baselineLoad.dir, { recursive: true, force: true });
});

function makeProvider({ withKern = true, withFontResolver = true, withAdvanceForCodePoint = false } = {}) {
  const log = [];
  const isCjk = (cp) => cp >= 0x4e00 && cp <= 0x9fff;
  const resolveId = (cp) => (isCjk(cp) ? 'CJK|400|normal' : 'LAT|400|normal');
  const provider = {
    getMetrics(face) {
      log.push(['metrics']);
      const s = face.sizePx;
      return { ascent: s * 0.8, descent: s * 0.2, lineGap: s * 0.05 };
    },
    getAdvance(face, cp) {
      log.push(['advance', cp]);
      const s = face.sizePx;
      if (cp === 0x20) return s * 0.3;
      if (cp === 0x09) return s * 1.2;
      if (cp === 0x2d) return s * 0.35;
      if (isCjk(cp)) return s * 1.0;
      if (cp >= 0x3000 && cp <= 0x303f) return s * 0.9;
      if (cp >= 0x30 && cp <= 0x39) return s * 0.58;
      if (cp >= 0x1f300) return s * 1.15;
      return s * 0.55;
    },
  };
  if (withKern) {
    provider.getKern = (face, a, b) => {
      log.push(['kern', a, b]);
      if (a === 0x41 && b === 0x56) return -0.5;
      if (a === 0x54 && b === 0x6f) return -0.25;
      return 0;
    };
  }
  if (withFontResolver) {
    provider.resolveForCodePoint = (face, cp) => {
      log.push(['resolve', cp]);
      return { codePoint: cp, face: isCjk(cp) ? 'CJK' : 'LAT', fontId: resolveId(cp), covered: true };
    };
  }
  if (withAdvanceForCodePoint) {
    provider.getAdvanceForCodePoint = (face, cp) => {
      log.push(['advanceFor', cp]);
      return { advance: provider.getAdvance(face, cp), fontId: resolveId(cp) };
    };
  }
  return { provider, log };
}

const TEXTS = [
  '你好 world 123\n第二行 test',
  'AVATAR ToWa Rd mixed 中文排版 ＡＢＣ 1234567890',
  'The quick brown fox jumps over the lazy dog. 敏捷的棕色狐狸跳过了懒狗。',
  '中文换行测试，标点禁则（开括号、句号。）与行尾处理。',
  'pre\twrap\t制表符\t对齐',
  'A\u200B\u0301 combining e\u0301 marks \uFFFD',
  'soft\u00ADhyphen wrap inside words',
  '',
];

const FONT = { family: 'M956', sizePx: 16, weight: 400 };

function optionMatrix() {
  const matrix = [];
  for (const text of TEXTS) {
    matrix.push({ text });
    matrix.push({ text, maxWidth: 72 });
    matrix.push({ text, maxWidth: 120, lineHeight: 1.5, letterSpacing: 0.25, wordSpacing: 1, textAlign: 'center' });
  }
  matrix.push({ text: TEXTS[0], fontSize: 12, maxWidth: 50, textAlign: 'right' });
  matrix.push({ text: TEXTS[0], fontSize: 24, maxWidth: 160, textAlign: 'justify' });
  matrix.push({ text: TEXTS[1], letterSpacing: 2, maxWidth: 90, lineHeight: 28 });
  matrix.push({ text: TEXTS[3], whiteSpace: 'pre-wrap', maxWidth: 80, letterSpacing: 1 });
  matrix.push({ text: TEXTS[3], whiteSpace: 'pre-line', maxWidth: 80 });
  matrix.push({ text: TEXTS[4], whiteSpace: 'pre', maxWidth: 120, tabSize: 4 });
  matrix.push({ text: TEXTS[4], whiteSpace: 'pre-wrap', tabSize: 16, letterSpacing: 0.5 });
  matrix.push({ text: TEXTS[1], whiteSpace: 'nowrap', maxWidth: 40 });
  matrix.push({ text: TEXTS[2], textTransform: 'uppercase', maxWidth: 100, textAlign: 'center' });
  matrix.push({ text: TEXTS[1], fontVariantNumeric: 'tabular-nums', maxWidth: 110, fontSize: 18, letterSpacing: 0.5 });
  matrix.push({ text: TEXTS[5], maxWidth: 60, letterSpacing: 0.75 });
  matrix.push({ text: TEXTS[6], maxWidth: 64, letterSpacing: 0.5 });
  return matrix;
}

function buildOptions(caseOpts, provider) {
  const opts = {
    text: caseOpts.text,
    font: { ...FONT, sizePx: caseOpts.fontSize || FONT.sizePx },
    metricsProvider: provider,
  };
  for (const key of [
    'maxWidth', 'lineHeight', 'letterSpacing', 'wordSpacing', 'textAlign',
    'whiteSpace', 'tabSize', 'textTransform', 'fontVariantNumeric',
  ]) {
    if (caseOpts[key] !== undefined) opts[key] = caseOpts[key];
  }
  return opts;
}

function snapshot(result) {
  return JSON.parse(JSON.stringify(result, (key, value) => (value === Infinity ? '__Infinity__' : value)));
}

test('M956: export surface matches the audit-tower-base baseline module', async (t) => {
  const base = await loadBaselineModule(t);
  if (!base) return;
  assert.deepEqual(Object.keys(optimized).sort(), Object.keys(base).sort());
});

test('M956: mixed CJK/Latin, wrap, fontSize, letterSpacing and textAlign layouts deep-equal baseline', async (t) => {
  const base = await loadBaselineModule(t);
  if (!base) return;
  const matrix = optionMatrix();
  for (const providerKind of [
    { withKern: true, withFontResolver: true },
    { withKern: true, withFontResolver: false },
    { withKern: false, withFontResolver: false },
  ]) {
    optimized.clearTextLayoutMemoCaches();
    base.clearTextLayoutMemoCaches();
    const { provider } = makeProvider(providerKind);
    for (let i = 0; i < matrix.length; i += 1) {
      const opts = buildOptions(matrix[i], provider);
      const expected = base.layoutText(opts);
      const actual = optimized.layoutText(opts);
      assert.deepStrictEqual(snapshot(actual), snapshot(expected), `case ${i}: ${JSON.stringify(matrix[i])}`);
      // Repeated call exercises the MRU memo-hit path and must stay identical.
      const again = optimized.layoutText(opts);
      assert.deepStrictEqual(snapshot(again), snapshot(expected), `repeat case ${i}`);
      const baseAgain = base.layoutText(opts);
      assert.deepStrictEqual(snapshot(baseAgain), snapshot(expected), `baseline repeat case ${i}`);
    }
    assert.deepStrictEqual(
      optimized.getTextLayoutMemoCacheStats(),
      base.getTextLayoutMemoCacheStats(),
      'memo stats must track baseline after identical workload',
    );
  }
});

test('M956: provider call sequences are unchanged by the buildItems hoist and kerning skip', async (t) => {
  const base = await loadBaselineModule(t);
  if (!base) return;
  const options = [
    { text: 'AV ToWa 你好 123', maxWidth: 64, letterSpacing: 0.5, wordSpacing: 1, lineHeight: 1.4 },
    { text: 'pre\t制表符\tA', whiteSpace: 'pre', tabSize: 8 },
    { text: 'tnum 0123456789 数字', maxWidth: 100, fontVariantNumeric: 'tabular-nums' },
  ];
  for (const kind of [
    { withKern: true, withFontResolver: true },
    { withKern: true, withFontResolver: true, withAdvanceForCodePoint: true },
    { withKern: false, withFontResolver: true },
  ]) {
    for (const opts of options) {
      optimized.clearTextLayoutMemoCaches();
      base.clearTextLayoutMemoCaches();
      const optRun = makeProvider(kind);
      const baseRun = makeProvider(kind);
      const actual = optimized.layoutText(buildOptions(opts, optRun.provider));
      const expected = base.layoutText(buildOptions(opts, baseRun.provider));
      assert.deepStrictEqual(snapshot(actual), snapshot(expected));
      assert.deepStrictEqual(optRun.log, baseRun.log, `provider call log for ${JSON.stringify(opts)} ${JSON.stringify(kind)}`);
    }
  }
});

test('M956: kernel memo LRU/eviction behavior and call counts match baseline', async (t) => {
  const base = await loadBaselineModule(t);
  if (!base) return;
  const ABI = optimized.TEXT_LAYOUT_KERNEL_ABI;
  const makeFakeKernel = (mod) => {
    const memory = { buffer: new ArrayBuffer(1 << 20) };
    const calls = { measure: 0, breakOpportunities: 0 };
    const view = () => new DataView(memory.buffer);
    const exportsTable = {
      memory,
      air_layout_text_abi_version: () => ABI.ABI_VERSION,
      air_layout_text_cluster_boundaries: () => 0,
      air_layout_text_break_opportunities(handle, assetId, textPtr, textLen, preserveSpaces, outPtr, outCap, countPtr) {
        calls.breakOpportunities += 1;
        const scalars = Array.from(new TextDecoder().decode(new Uint8Array(memory.buffer, textPtr, textLen)));
        const opportunities = [];
        for (let i = 1; i < scalars.length; i += 1) {
          if (preserveSpaces === 1 || scalars[i] !== ' ') opportunities.push(i);
        }
        const dv = view();
        dv.setUint32(countPtr, opportunities.length, true);
        for (let i = 0; i < opportunities.length && i < outCap; i += 1) dv.setUint32(outPtr + i * 4, opportunities[i], true);
        return ABI.STATUS.OK;
      },
      air_layout_text_kinsoku_intervals: () => 0,
      air_layout_text_measure(handle, assetId, textPtr, textLen, optionsPtr, advancesPtr, advancesCap, countPtr, metricsPtr) {
        calls.measure += 1;
        const dv = view();
        const scalars = Array.from(new TextDecoder().decode(new Uint8Array(memory.buffer, textPtr, textLen)));
        const fontSizePx = dv.getFloat32(optionsPtr + 0, true);
        const advances = scalars.map((_ch, i) => Math.fround(fontSizePx * 0.5 + i * 0.01));
        dv.setUint32(countPtr, advances.length, true);
        for (let i = 0; i < advances.length && i < advancesCap; i += 1) dv.setFloat32(advancesPtr + i * 4, advances[i], true);
        dv.setFloat32(metricsPtr + 0, fontSizePx * 0.8, true);
        dv.setFloat32(metricsPtr + 4, fontSizePx * 0.2, true);
        dv.setFloat32(metricsPtr + 8, fontSizePx * 1.2, true);
        dv.setFloat32(metricsPtr + 12, fontSizePx, true);
        dv.setFloat32(metricsPtr + 16, fontSizePx, true);
        dv.setFloat32(metricsPtr + 20, fontSizePx * 0.5, true);
        return ABI.STATUS.OK;
      },
      air_layout_session_new: () => 1,
      air_layout_session_free: () => {},
      air_layout_register_font_asset: () => 0,
      air_layout_input_ensure_capacity: () => 1024,
      air_layout_input_capacity: () => 1 << 16,
    };
    return { kernel: mod.createTextLayoutKernel(exportsTable, { fontAssetBytes: new Uint8Array([1, 2, 3]), fontAssetId: 1 }), calls };
  };
  const optRun = makeFakeKernel(optimized);
  const baseRun = makeFakeKernel(base);
  const opts = { fontSizePx: 16, letterSpacing: 1, wordSpacing: 2, lineHeightPx: 20, whiteSpace: 'pre-wrap', tabSize: 4, applyKerning: true, tabularNumeric: true };
  const workload = [];
  for (let i = 0; i < 4200; i += 1) workload.push(`k${i.toString(36)} 文本`);
  for (let i = 0; i < 40; i += 1) workload.push(`k${i.toString(36)} 文本`);
  for (let i = 0; i < 100; i += 1) workload.push(`k${(i * 7).toString(36)} 文本`);
  for (const text of workload) {
    const optM = optRun.kernel.measure(text, opts);
    const baseM = baseRun.kernel.measure(text, opts);
    assert.deepStrictEqual(optM, baseM);
    const optB = optRun.kernel.breakOpportunities(text, { preserveSpaces: false });
    const baseB = baseRun.kernel.breakOpportunities(text, { preserveSpaces: false });
    assert.deepStrictEqual(optB, baseB);
  }
  assert.deepStrictEqual(optRun.calls, baseRun.calls, 'kernel crossing counts must equal baseline under LRU eviction');
  optRun.kernel.dispose();
  baseRun.kernel.dispose();
});

test('M956: item plan/memo eviction parity and mutation isolation', async (t) => {
  const base = await loadBaselineModule(t);
  if (!base) return;
  optimized.clearTextLayoutMemoCaches();
  base.clearTextLayoutMemoCaches();
  const { provider } = makeProvider();
  // Fill past the 64-entry item-plan limit to force eviction, then revisit.
  const texts = [];
  for (let i = 0; i < 90; i += 1) texts.push(`行${i} abc ${'x'.repeat(i % 7)}`);
  for (let i = 0; i < texts.length; i += 1) {
    const opts = { text: texts[i], font: FONT, maxWidth: 60, metricsProvider: provider };
    const expected = base.layoutText(opts);
    const actual = optimized.layoutText(opts);
    assert.deepStrictEqual(snapshot(actual), snapshot(expected), `plan workload ${i}`);
  }
  for (let i = 0; i < 12; i += 1) {
    const opts = { text: texts[i], font: FONT, maxWidth: 60, metricsProvider: provider };
    assert.deepStrictEqual(snapshot(optimized.layoutText(opts)), snapshot(base.layoutText(opts)), `revisit ${i}`);
  }
  const opts = { text: texts[3], font: FONT, maxWidth: 60, metricsProvider: provider };
  const first = optimized.layoutText(opts);
  first.lines[0].glyphs.length = 0;
  first.rect.width = -1;
  const clean = optimized.layoutText(opts);
  assert.deepStrictEqual(snapshot(clean), snapshot(base.layoutText(opts)), 'mutated result must not leak into memo');
  const stats = optimized.getTextLayoutMemoCacheStats();
  assert.ok(stats.wrapPlanEntries >= 1 && stats.wrapPlanChars >= 0);
});
