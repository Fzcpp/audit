import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import {
  parseArgs, matchGroupCode, extractInlineScripts, prepareBuildSource,
  classifyCheck, compareCaseResults, decodePng, sampleRegion, renderMarkdownReport, deepEqualValue,
} from './core.mjs';
import {
  assertSafeOutDir, discoverCaseDirs, pixelDiffBuffers, resolveMainRootFromGit,
} from './run-all.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function check(id, pass, actual, expected) {
  return { id, claim: `claim for ${id}`, expected, actual, pass, detail: '' };
}

test('classifyCheck: only chrome pass && !typora pass is divergenceConfirmed', () => {
  const c1 = classifyCheck(check('x', true, null, null), check('x', false, 'bar', null));
  assert.equal(c1.divergenceConfirmed, true);
  assert.equal(c1.confirmedDivergence, true);
  assert.equal(c1.fixtureInvalidOrBothDiff, false);
  assert.equal(c1.status, 'confirmed-divergence');

  const c2 = classifyCheck(check('x', true, 'a', 'a'), check('x', true, 'a', 'a'));
  assert.equal(c2.divergenceConfirmed, false);
  assert.equal(c2.fixtureInvalidOrBothDiff, false);
  assert.equal(c2.status, 'both-pass');

  const c3 = classifyCheck(check('x', false, 'chrome-val', 'want'), check('x', false, 'typora-val', 'want'));
  assert.equal(c3.divergenceConfirmed, false);
  assert.equal(c3.fixtureInvalidOrBothDiff, true);
  assert.equal(c3.bothDiff, true);
  assert.equal(c3.status, 'both-diff-chrome-failed');
  assert.ok(c3.notes.some((n) => n.includes('不能算 typora bug')));

  const c4 = classifyCheck(check('x', false, 'same-bad', 'want'), check('x', false, 'same-bad', 'want'));
  assert.equal(c4.divergenceConfirmed, false);
  assert.equal(c4.fixtureInvalidOrBothDiff, true);
  assert.equal(c4.bothDiff, false);
  assert.equal(c4.status, 'fixture-invalid-chrome-failed');

  const c5 = classifyCheck(check('x', false, 'wrong', 'want'), check('x', true, 'want', 'want'));
  assert.equal(c5.divergenceConfirmed, false);
  assert.equal(c5.fixtureInvalidOrBothDiff, true);
  assert.equal(c5.bothDiff, false);
});

test('compareCaseResults aligns checks by id when order differs between arms', () => {
  const chrome = {
    caseId: '01-demo',
    checks: [check('a', true, 1, 1), check('b', true, 2, 2), check('c', true, 3, 3)],
  };
  const typo = {
    caseId: '01-demo',
    checks: [check('c', false, 'bad', 3), check('a', true, 1, 1), check('b', true, 2, 2)],
  };
  const r = compareCaseResults({ caseDir: '01-demo', chromeRaw: chrome, typoRaw: typo });
  assert.deepEqual(r.checks.map((c) => c.id), ['a', 'b', 'c']);
  assert.deepEqual(r.checks.map((c) => c.divergenceConfirmed), [false, false, true]);
  assert.equal(r.verdict, 'confirmed');
  assert.equal(r.partial, false);
  assert.equal(r.counts.confirmed, 1);
});

test('compareCaseResults handles missing checks, missing arms, undefined values and verdict categories', () => {
  const withUndef = {
    caseId: 'x',
    checks: [{ id: 'u', claim: '', expected: undefined, actual: undefined, pass: true }],
  };
  const u = compareCaseResults({ caseDir: '01-x', chromeRaw: withUndef, typoRaw: withUndef });
  assert.equal(u.checks[0].typora.pass, true);
  assert.equal(u.checks[0].chromeNative.expected, null);

  const missingOne = compareCaseResults({
    caseDir: '01-x',
    chromeRaw: { caseId: 'x', checks: [check('a', true, 1, 1), check('onlyChrome', true, 1, 1)] },
    typoRaw: { caseId: 'x', checks: [check('a', true, 1, 1)] },
  });
  assert.equal(missingOne.partial, true);
  const missRow = missingOne.checks.find((c) => c.id === 'onlyChrome');
  assert.equal(missRow.partial, true);
  assert.equal(missRow.divergenceConfirmed, false);
  assert.equal(missRow.fixtureInvalidOrBothDiff, true);

  const noResult = compareCaseResults({ caseDir: '01-x', chromeRaw: null, typoRaw: null, errors: { chrome: 'timeout', typo: 'crash' } });
  assert.equal(noResult.partial, true);
  assert.equal(noResult.verdict, 'inconclusive-run-error');

  const notRepro = compareCaseResults({
    caseDir: '01-x',
    chromeRaw: { checks: [check('a', true, 1, 1)] },
    typoRaw: { checks: [check('a', true, 1, 1)] },
  });
  assert.equal(notRepro.verdict, 'not-reproduced');

  const partialConf = compareCaseResults({
    caseDir: '01-x',
    chromeRaw: { checks: [check('a', true, 1, 1), check('b', false, 0, 1)] },
    typoRaw: { checks: [check('a', false, 2, 1), check('b', false, 0, 1)] },
  });
  assert.equal(partialConf.verdict, 'partial-confirmed');
  assert.equal(partialConf.counts.confirmed, 1);
  assert.equal(partialConf.counts.invalidOrBothDiff, 1);
});

test('deepEqualValue ignores undefined object properties like JSON.stringify', () => {
  assert.equal(deepEqualValue({ a: 1, b: undefined }, { a: 1 }), true);
  assert.equal(deepEqualValue([1, undefined], [1, undefined]), true);
  assert.equal(deepEqualValue({ a: 1 }, { a: 2 }), false);
});

test('matchGroupCode recognizes A1-A8 directory naming conventions', () => {
  assert.equal(matchGroupCode('', '01-dataset-delete-property'), 'A1');
  assert.equal(matchGroupCode('', '02-filter-drop-shadow'), 'A2');
  assert.equal(matchGroupCode('', '03-attribute-value-dedup'), 'A3');
  assert.equal(matchGroupCode('', '04-events-w3c-semantics'), 'A4');
  assert.equal(matchGroupCode('', '05-innerhtml-parser'), 'A5');
  assert.equal(matchGroupCode('', '06-font-cache-generation'), 'A6');
  assert.equal(matchGroupCode('', '07-shadow-margin-metrics'), 'A7');
  assert.equal(matchGroupCode('', '08-template-cache-wiring'), 'A8');
});

test('extractInlineScripts and prepareBuildSource keep external scripts and move inline code to case.js', () => {
  const html = `<!doctype html><html><head><script src="./vendor.js"></script></head><body><div id="x">1</div><script>(function(){ window.a = 1; })();</script><script>\nwindow.b = 2;\n</script></body></html>`;
  const { scripts, htmlWithoutInline } = extractInlineScripts(html);
  assert.equal(scripts.length, 2);
  assert.ok(htmlWithoutInline.includes('<script src="./vendor.js"></script>'));
  assert.ok(!htmlWithoutInline.includes('window.a = 1'));

  const prep = prepareBuildSource(html);
  assert.equal(prep.inlineCount, 2);
  assert.ok(prep.html.includes('<script src="./case.js"></script>'));
  assert.ok(prep.html.includes('<script src="./vendor.js"></script>'));
  assert.ok(prep.caseJs.includes('window.a = 1'));
  assert.ok(prep.caseJs.includes('window.b = 2'));
  assert.throws(() => prepareBuildSource('<html><body>no script</body></html>'), /no inline/);
});

test('parseArgs validates mode/method and parses flags', () => {
  const cfg = parseArgs(['--cases-dir', '/tmp/cases', '--typora-root', '/tmp/typ', '--out-dir', '/tmp/out', '--mode', 'chrome-only', '--typora-method', 'shim-inject', '--viewport', '390x844', '--only', '01,07', '--allow-partial']);
  assert.equal(cfg.mode, 'chrome-only');
  assert.equal(cfg.typoraMethod, 'shim-inject');
  assert.deepEqual(cfg.viewport, { width: 390, height: 844 });
  assert.deepEqual(cfg.only, ['01', '07']);
  assert.equal(cfg.allowPartial, true);
  assert.throws(() => parseArgs(['--mode', 'bogus']), /Invalid --mode/);
  assert.throws(() => parseArgs(['--typora-method', 'bogus']), /Invalid --typora-method/);
});

test('assertSafeOutDir and discoverCaseDirs enforce scope safety and deterministic group order', () => {
  assert.throws(() => assertSafeOutDir(''), /--out-dir/);
  assert.throws(() => assertSafeOutDir('D:/Projects2027/lowpoly-game/typora-wt-audit/out/x'), /Refusing/);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm33-core-test-'));
  try {
    const okDir = assertSafeOutDir(path.join(tmp, 'out'));
    assert.equal(okDir, path.resolve(tmp, 'out'));
    const cases = path.join(tmp, 'cases');
    for (const d of ['03-b', '01-a', '02-c', '09-not-our-group']) {
      fs.mkdirSync(path.join(cases, d), { recursive: true });
      fs.writeFileSync(path.join(cases, d, 'index.html'), '<html></html>');
    }
    assert.deepEqual(discoverCaseDirs(cases), ['01-a', '02-c', '03-b'], '未映射目录(09-*)不属于任何 GROUP_DEFS 组，允许忽略');
    assert.deepEqual(discoverCaseDirs(cases, ['03']), ['03-b']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  assert.ok(path.isAbsolute(resolveMainRootFromGit()));
});

function makeCaseDir(casesDir, name) {
  fs.mkdirSync(path.join(casesDir, name), { recursive: true });
  fs.writeFileSync(path.join(casesDir, name, 'index.html'), '<html></html>');
}

test('discoverCaseDirs 拒绝同组别名目录碰撞（不得静默丢弃任一夹具）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm176-discover-alias-'));
  try {
    const cases = path.join(tmp, 'cases');
    for (const d of ['01-a-copy', '01-a']) makeCaseDir(cases, d);
    assert.throws(() => discoverCaseDirs(cases), /duplicate case dir for group A1/, '数字前缀别名必须诚实拒绝而非静默丢弃');
    const cases2 = path.join(tmp, 'cases2');
    makeCaseDir(cases2, 'zz-filter-fixture');
    makeCaseDir(cases2, '02-filter-drop-shadow');
    assert.throws(() => discoverCaseDirs(cases2), /duplicate case dir for group A2/, '关键词命中的别名同样不得静默丢弃');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('discoverCaseDirs --only 无匹配必须报错（零用例不得以空报告冒充运行成功）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm176-discover-only-'));
  try {
    const cases = path.join(tmp, 'cases');
    makeCaseDir(cases, '01-a');
    makeCaseDir(cases, '02-c');
    assert.throws(() => discoverCaseDirs(cases, ['99']), /--only matched no cases/, '数值 --only 无匹配必须诚实拒绝');
    assert.throws(() => discoverCaseDirs(cases, ['no-such-case']), /--only matched no cases/, '名称 --only 无匹配必须诚实拒绝');
    assert.deepEqual(discoverCaseDirs(cases, ['01']), ['01-a'], '正常 --only 过滤不受影响');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('discoverCaseDirs 兼容真实八案目录布局（CASE_IDS 顺序与订单一致）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm176-discover-real-'));
  try {
    const cases = path.join(tmp, 'cases');
    const realIds = [
      '01-dataset-delete-property', '02-filter-drop-shadow', '03-attribute-value-dedup',
      '04-events-w3c-semantics', '05-innerhtml-parser', '06-font-cache-generation',
      '07-shadow-margin-metrics', '08-template-cache-wiring',
    ];
    for (const d of [...realIds].reverse()) makeCaseDir(cases, d);
    assert.deepEqual(discoverCaseDirs(cases), realIds, '真实布局按 GROUP_DEFS 数字序返回，不受创建时间影响');
    assert.deepEqual(discoverCaseDirs(cases, ['03']), ['03-attribute-value-dedup']);
    assert.deepEqual(discoverCaseDirs(cases, ['07', '01']), ['01-dataset-delete-property', '07-shadow-margin-metrics']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeTinyPng(width, height, colorAt) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const base = y * (width * 4 + 1);
    raw[base] = 0;
    for (let x = 0; x < width; x += 1) {
      const c = colorAt(x, y);
      const o = base + 1 + x * 4;
      raw[o] = c[0]; raw[o + 1] = c[1]; raw[o + 2] = c[2]; raw[o + 3] = 255;
    }
  }
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('decodePng + sampleRegion + pixelDiffBuffers measure dark shadow pixels and diffs', () => {
  const buf = makeTinyPng(20, 20, (x, y) => (x >= 2 && x < 8 && y >= 5 && y < 9 ? [30, 30, 30] : [255, 255, 255]));
  const png = decodePng(buf);
  assert.equal(png.width, 20);
  const shadow = sampleRegion(png, { x: 2, y: 5, width: 6, height: 4 });
  assert.equal(shadow.darkPixelCount, 24);
  const blank = sampleRegion(png, { x: 12, y: 2, width: 4, height: 4 });
  assert.equal(blank.darkPixelCount, 0);
  assert.equal(blank.nonWhitePixelCount, 0);

  const blankPng = decodePng(makeTinyPng(20, 20, () => [255, 255, 255]));
  const diff = pixelDiffBuffers(png, blankPng);
  assert.equal(diff.changed, 24);
  assert.equal(diff.maxChannelDelta, 225);
  assert.equal(diff.ratio, 24 / 400);
});

test('renderMarkdownReport includes summary table and honest fixture-invalid labeling', () => {
  const r = compareCaseResults({
    caseDir: '01-dataset-delete-property',
    chromeRaw: { title: 'A1', checks: [check('d1', true, null, null)] },
    typoRaw: { title: 'A1', checks: [check('d1', false, 'bar', null)] },
  });
  const md = renderMarkdownReport([r], { chromiumVersion: '140.0', viewport: { width: 800, height: 700 } });
  assert.ok(md.includes('docs/08 八组基线分歧动态实测报告'));
  assert.ok(md.includes('确认存在缺陷'));
  assert.ok(md.includes('夹具预期可能有误或 Chrome 行为差异，不能算 typora bug'));
  const r2 = compareCaseResults({
    caseDir: '01-dataset-delete-property',
    chromeRaw: { title: 'A1', checks: [check('f1', false, 'x', 'y')] },
    typoRaw: { title: 'A1', checks: [check('f1', false, 'z', 'y')] },
  });
  const md2 = renderMarkdownReport([r2], {});
  assert.ok(md2.includes('夹具预期可能有误或 Chrome 行为差异，不能算 typora bug'));
  assert.ok(md2.includes('夹具有误'));
});

test('runner sources contain no eval( or new Function literal', () => {
  const files = [
    path.resolve(__dirname, './core.mjs'),
    path.resolve(__dirname, './run-all.mjs'),
    path.resolve(__dirname, './sidecar.template.mjs'),
    path.resolve(__dirname, './probes.mjs'),
  ];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!/\beval\s*\(/.test(text), `eval( found in ${file}`);
    assert.ok(!/new\s+Function/.test(text), `new Function found in ${file}`);
  }
});

test('P1-1 regression: independent probes never hardcode Chrome pass=0; non-comparable items go to diagnosticsOnly', async () => {
  const { recomputeIndependentForExistingRow, computeExternalEvidenceConfirmsDivergence } = await import('./run-all.mjs');
  const probesSrc = fs.readFileSync(path.resolve(__dirname, './probes.mjs'), 'utf8');
  assert.ok(!probesSrc.includes('a3-same-value-attr-no-layout\', '), 'a3 same-value layout probe must not be a pass probe');
  assert.ok(!probesSrc.includes('a7-zindex-style-layout-dirty\', '), 'a7 zindex layout probe must not be a pass probe');

  const fakeRow = {
    groupCode: 'A3',
    counts: { confirmed: 0 },
    pageChecksVerdict: 'not-reproduced',
    independentProbes: {
      chrome: { probes: [
        check('real-dom-a', true, 'x', 'x'),
        { id: 'a3-same-value-attr-no-layout', expected: 0, actual: 0, pass: true },
      ] },
      typora: { probes: [
        check('real-dom-a', false, 'y', 'x'),
        { id: 'a3-same-value-attr-no-layout', expected: 0, actual: 1, pass: false },
      ] },
      comparison: [], summary: { total: 2, confirmed: 2 },
    },
  };
  recomputeIndependentForExistingRow(fakeRow);
  assert.equal(fakeRow.independentProbes.comparison.length, 1);
  assert.equal(fakeRow.independentProbes.summary.total, 1);
  assert.equal(fakeRow.independentProbes.summary.confirmed, 1);
  assert.equal(fakeRow.independentProbes.summary.chromePassed, 1);
  assert.equal(fakeRow.independentProbes.diagnosticsOnly.items.length, 1);
  const diag = fakeRow.independentProbes.diagnosticsOnly.items[0];
  assert.equal(diag.diagnosticOnly, true);
  assert.equal(diag.pass, null);
  assert.equal(diag.divergenceConfirmed, false);
  assert.equal(diag.chrome.appStatsLayouts, null);

  // Without real independent confirmed and without pixel evidence, diagnosticOnly must NOT trigger external confirmation
  const nonConfFake = {
    groupCode: 'A3',
    independentProbes: {
      chrome: { probes: [{ id: 'a3-same-value-attr-no-layout', pass: true, actual: 0 }] },
      typora: { probes: [{ id: 'a3-same-value-attr-no-layout', pass: false, actual: 1 }] },
      comparison: [{ divergenceConfirmed: true }], summary: { total: 1, confirmed: 1 },
    },
  };
  recomputeIndependentForExistingRow(nonConfFake);
  assert.equal(nonConfFake.independentProbes.summary.confirmed, 0);
  const extConf = computeExternalEvidenceConfirmsDivergence({
    pageConfirmedCount: 0, pageVerdict: 'not-reproduced', independent: nonConfFake.independentProbes, external: {},
  });
  assert.equal(extConf, false);
});

test('P2-1/P2-2/P2-3: committed results.json + crosscheck render byte-identical to committed Markdown', async () => {
  const { buildShimCrosscheckPayload } = await import('./run-all.mjs');
  const reportsDir = path.resolve(__dirname, '../../../reports/divergences');
  const payload = JSON.parse(fs.readFileSync(path.join(reportsDir, 'results.json'), 'utf8'));
  const cross = JSON.parse(fs.readFileSync(path.join(reportsDir, 'shim-inject-crosscheck.json'), 'utf8'));
  const mdOnDisk = fs.readFileSync(path.join(reportsDir, 'DIVERGENCES-LIVE-REPORT.md'), 'utf8').replace(/\r\n/g, '\n');
  const mdGenerated = renderMarkdownReport(payload.cases, { ...payload.meta, crosscheck: cross });
  assert.equal(mdGenerated, mdOnDisk, 'renderMarkdownReport must reproduce committed DIVERGENCES-LIVE-REPORT.md with zero diff');

  // P1-1 numeric assertions on committed deliverable
  assert.equal(payload.summary.totalConfirmedChecks, 52);
  assert.equal(payload.summary.independentTotalChecks, 33);
  assert.equal(payload.summary.independentChromePassed, 33);
  assert.equal(payload.summary.independentConfirmedChecks, 31);
  assert.equal(payload.summary.independentDiagnosticsOnlyItems, 2);
  for (const c of payload.cases) {
    assert.ok(c.checks.every((ch) => ch.chromeNative.pass === true), 'chrome native must be 93/93 pass');
    for (const cmp of c.independentProbes?.comparison || []) {
      assert.ok(!['a3-same-value-attr-no-layout', 'a7-zindex-style-layout-dirty'].includes(cmp.id));
    }
  }

  // P2-3 wording distinction in 1B table
  assert.ok(mdGenerated.includes('两侧页内均未抓红（一致通过）'));
  assert.ok(mdGenerated.includes('完全一致（分歧项相同）'));
  assert.ok(!mdGenerated.includes('完全一致（同为 DOM shim 缺陷）'));

  // P2-2 crosscheck generation & reproduction docs
  const pseudoFull = {
    meta: { typoraMethod: 'shim-inject', chromiumVersion: '140.0.7339.16', sourceCommit: '70ef627' },
    generatedAt: '2026-12-24T00:00:00.000Z',
    summary: { totalCases: 1 },
    cases: [{ caseDir: '01-a', groupCode: 'A1', chromeSummary: { passCount: 1, total: 1 }, typoSummary: { passCount: 0, total: 1 }, counts: { confirmed: 1 }, verdict: 'confirmed', checks: [{ id: 'x', chromeNative: { pass: true }, typora: { pass: false }, divergenceConfirmed: true }] }],
  };
  const ccOut = buildShimCrosscheckPayload(pseudoFull);
  assert.equal(ccOut.mode, 'shim-inject');
  assert.equal(ccOut.cases[0].checks[0].id, 'x');
  assert.ok(mdGenerated.includes('--typora-method shim-inject'));
  assert.ok(mdGenerated.includes('--crosscheck-results'));
});
