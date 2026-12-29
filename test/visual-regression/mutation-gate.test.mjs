import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  MUTATION_GATE_SCHEMA,
  MUTATION_SPECS,
  DEFAULT_PLAYWRIGHT_FROM,
  parseArgs,
  isForbiddenOutDir,
  buildMutationSummary,
  assessCaseMutation,
  assessFlowMutation,
  injectMutationIntoHtml,
  startMutationServer,
  main,
} from '../../tools/visual-regression/mutation-gate.mjs';
import { isAuditReportsPath, resolveOriginalEntryRel } from '../../tools/visual-regression/main-screen-gate.mjs';
import { evaluateCaseGate, computeMaskedPaintDiff, computeRecall } from '../../tools/visual-regression/checks.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL_PATH = path.resolve(HERE, '..', '..', 'tools', 'visual-regression', 'mutation-gate.mjs');

function goodEval(overrides = {}) {
  return {
    pass: true,
    reasons: [],
    checks: {
      recallPass: true,
      fabricatedPass: true,
      overlapPass: true,
      areaPass: true,
      paintPass: true,
      blobPass: true,
      degraded: false,
      textInkPass: true,
      duplicateTextPass: true,
      badgePass: true,
      ...overrides,
    },
  };
}

function evalRun(metrics, checks) {
  const merged = { ...checks };
  const pass = Object.keys(merged)
    .filter((k) => k !== 'degraded')
    .every((k) => merged[k] === true) && merged.degraded !== true;
  return { metrics, evaluation: { pass, checks: merged, reasons: [] }, mutationApplied: true };
}

function httpGet(url) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolvePromise({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', rejectPromise);
  });
}

test('M501-01 schema 常量与 MUTATION_SPECS 数量、冻结、唯一 id', () => {
  assert.equal(MUTATION_GATE_SCHEMA, 'audit-main-screen-mutation-gate/1');
  assert.equal(MUTATION_SPECS.length, 15);
  assert.equal(Object.isFrozen(MUTATION_SPECS), true);
  const expectedIds = [
    'missing-texts', 'fabricated-label', 'overlap-pair', 'large-color-blob',
    'localized-blob', 'area-mask-gaming', 'degraded-snapshot',
    'flat-box-over-text', 'duplicate-rendered-item', 'badge-occluded-by-layer',
    'flow-click-blocked',
    'air1-no-ready', 'air1-renderedtext-missing', 'air1-fabricated', 'air1-blank-canvas',
  ];
  assert.deepEqual(MUTATION_SPECS.map((s) => s.id), expectedIds);
  assert.equal(new Set(MUTATION_SPECS.map((s) => s.id)).size, 15);
  for (const s of MUTATION_SPECS) {
    assert.equal(Object.isFrozen(s), true);
    assert.equal(typeof s.title, 'string');
    assert.ok(s.title.length > 0);
  }
});

test('M501-02 每个 case 变异 targetCheck 都是真实判官 checks 键名或 degraded 特判，flow 仅 1 个', () => {
  const judgeKeys = Object.keys(goodEval().checks);
  const caseAllowed = new Set([
    'recallPass', 'fabricatedPass', 'overlapPass', 'areaPass', 'paintPass', 'blobPass', 'degraded',
    'textInkPass', 'duplicateTextPass', 'badgePass',
    'air1BootPass', 'air1TextPass', 'air1PixelPass',
  ]);
  const caseTargets = [];
  const flowSpecs = [];
  for (const s of MUTATION_SPECS) {
    assert.ok(s.scope === 'case' || s.scope === 'flow');
    if (s.scope === 'case') {
      assert.ok(caseAllowed.has(s.targetCheck), `非法 targetCheck: ${s.targetCheck}`);
      const isAir1Spec = s.adapterKind === 'air1';
      assert.ok(
        s.targetCheck === 'degraded' || judgeKeys.includes(s.targetCheck) || isAir1Spec,
        `targetCheck ${s.targetCheck} 须是判官键名、degraded 特判或 AIR1 专属键`,
      );
      caseTargets.push(s.targetCheck);
    } else {
      flowSpecs.push(s);
      assert.equal(s.targetCheck, 'flowPass');
    }
  }
  // 旧 overlay 10 个 targetCheck 各 1 + AIR1 3 个新键（air1TextPass 被 missing/fabricated 共用 2 次）
  assert.equal(caseTargets.length, 14);
  assert.equal(flowSpecs.length, 1);
  assert.equal(flowSpecs[0].id, 'flow-click-blocked');
  assert.equal(new Set(caseTargets).size, 13);
});

test('M501-03 parseArgs 默认参数：默认 games、--chrome 兜底、--playwright-from 默认', () => {
  const a = parseArgs(['--site-root', '/tmp/site', '--out', '/tmp/out']);
  assert.equal(a.siteRoot, '/tmp/site');
  assert.equal(a.out, '/tmp/out');
  assert.deepEqual(a.games, ['boxhead', 'random-dice']);
  assert.equal(a.ci, false);
  assert.equal(a.playwrightFrom, DEFAULT_PLAYWRIGHT_FROM);
  assert.equal(typeof a.chrome, 'string');
  assert.ok(a.chrome.length > 0);
  const bare = parseArgs([]);
  assert.deepEqual(bare.games, ['boxhead', 'random-dice']);
  assert.equal(bare.siteRoot, null);
  assert.equal(bare.out, null);
});

test('M501-04 parseArgs 全参数与 --key=value 形式、去重', () => {
  const a = parseArgs([
    '--site-root=/s', '--out=/o', '--games', 'boxhead, random-dice,boxhead',
    '--chrome=/usr/bin/chromium', '--playwright-from', '/pw', '--ci',
  ]);
  assert.equal(a.siteRoot, '/s');
  assert.equal(a.out, '/o');
  assert.deepEqual(a.games, ['boxhead', 'random-dice']);
  assert.equal(a.chrome, '/usr/bin/chromium');
  assert.equal(a.playwrightFrom, '/pw');
  assert.equal(a.ci, true);
});

test('M501-05 parseArgs 未知参数抛 Error', () => {
  assert.throws(() => parseArgs(['--unknown-x']), Error);
  assert.throws(() => parseArgs(['--site-root', '/s', 'positional']), Error);
  assert.throws(() => parseArgs(['--ci=true']), Error);
  assert.throws(() => parseArgs('not-an-array'), Error);
});

test('M501-06 parseArgs 缺值抛 Error（末尾缺值与下一项为选项）', () => {
  assert.throws(() => parseArgs(['--site-root']), Error);
  assert.throws(() => parseArgs(['--out']), Error);
  assert.throws(() => parseArgs(['--games']), Error);
  assert.throws(() => parseArgs(['--chrome']), Error);
  assert.throws(() => parseArgs(['--playwright-from']), Error);
  assert.throws(() => parseArgs(['--out', '--ci']), Error);
});

test('M501-07 parseArgs --games 为空抛 Error，非法字符也抛 Error', () => {
  for (const bad of ['', ' , ', ',,', '   ']) {
    assert.throws(() => parseArgs(['--games', bad]), /--games 不能为空/);
  }
  assert.throws(() => parseArgs(['--games', 'bad/id']), Error);
  assert.throws(() => parseArgs(['--games', 'box head']), Error);
});

test('M501-08 isForbiddenOutDir 与 isAuditReportsPath 拒绝 audit/reports 及大小写变体', () => {
  const fakeAudit = path.resolve(os.tmpdir(), 'fake-audit-root');
  const insideReports = path.join(fakeAudit, 'reports', 'mut');
  assert.equal(isAuditReportsPath(insideReports, fakeAudit), true);
  assert.equal(isForbiddenOutDir(insideReports, fakeAudit), true);
  assert.equal(isForbiddenOutDir(path.join(fakeAudit, 'Reports'), fakeAudit), true);
  assert.equal(isForbiddenOutDir(path.join(fakeAudit, 'REPORTS', 'x'), fakeAudit), true);
  assert.equal(isForbiddenOutDir('/tmp/Audit/RePoRtS/out'), true);
  assert.equal(isForbiddenOutDir('D:\\Work\\AUDIT\\reports\\mut'), true);
  assert.equal(isForbiddenOutDir('/tmp/mut-out-clean'), false);
  assert.equal(isForbiddenOutDir('/tmp/out/visual-regression'), false);
  assert.equal(isForbiddenOutDir(null), true);
});

test('M501-09 main 对 --out 指向 audit/reports 及大小写变体返回 exit 2', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mut-gate-out-'));
  try {
    for (const sub of ['audit/reports/m1', 'audit/Reports/m2', 'audit/REPORTS']) {
      const target = path.join(tmp, ...sub.split('/'));
      const code = await main(['--site-root', tmp, '--out', target], {
        stderr: () => {},
        stdout: () => {},
      });
      assert.equal(code, 2, `${target} 应 exit 2`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M501-10 main 对缺 --site-root / 缺 --out / 未知参数 / --games 空返回 exit 2', async () => {
  const silent = { stderr: () => {}, stdout: () => {} };
  assert.equal(await main(['--out', '/tmp/x'], silent), 2);
  assert.equal(await main(['--site-root', '/tmp/x'], silent), 2);
  assert.equal(await main(['--site-root', '/tmp/x', '--out', '/tmp/y', '--bogus'], silent), 2);
  assert.equal(await main(['--site-root', '/tmp/x', '--out', '/tmp/y', '--games', ''], silent), 2);
  assert.equal(await main(['--site-root'], silent), 2);
});

test('M501-11 buildMutationSummary 全部 ok/caught 且非空洞时 pass=true', () => {
  const s = buildMutationSummary([
    { game: 'boxhead', id: 'a', targetCheck: 'recallPass', caught: true, ok: true, vacuousBaseline: false },
    { game: 'random-dice', id: 'b', targetCheck: 'paintPass', caught: true, ok: true, vacuousBaseline: false },
  ]);
  assert.deepEqual(s, { total: 2, caught: 2, failed: 0, pass: true });
});

test('M501-12 buildMutationSummary 任一 caught=false 时 pass=false', () => {
  const s = buildMutationSummary([
    { game: 'boxhead', id: 'a', caught: true, ok: true, vacuousBaseline: false },
    { game: 'boxhead', id: 'b', caught: false, ok: false, vacuousBaseline: false },
  ]);
  assert.equal(s.pass, false);
  assert.equal(s.total, 2);
  assert.equal(s.failed, 1);
});

test('M501-13 buildMutationSummary 任一 vacuousBaseline=true 或 ok=false 时 pass=false（即使 caught=true）', () => {
  const vac = buildMutationSummary([
    { game: 'boxhead', id: 'a', caught: true, ok: true, vacuousBaseline: true },
  ]);
  assert.equal(vac.pass, false);
  const notOk = buildMutationSummary([
    { game: 'boxhead', id: 'a', caught: true, ok: false, vacuousBaseline: false },
  ]);
  assert.equal(notOk.pass, false);
});

test('M501-14 buildMutationSummary 空数组与非数组 fail-closed（pass=false）', () => {
  assert.deepEqual(buildMutationSummary([]), { total: 0, caught: 0, failed: 0, pass: false });
  assert.equal(buildMutationSummary(null).pass, false);
  assert.equal(buildMutationSummary(undefined).pass, false);
});

test('M501-15 assessCaseMutation 非空洞：基线目标项红则 vacuousBaseline=true 且 caught=false', () => {
  const spec = MUTATION_SPECS.find((s) => s.id === 'paintPass' || s.targetCheck === 'paintPass');
  const goodBase = evalRun({ paintRatio: 0.01 }, goodEval().checks);
  const mutCaught = evalRun({ paintRatio: 0.2 }, { ...goodEval().checks, paintPass: false });
  const okRes = assessCaseMutation(spec, goodBase, mutCaught);
  assert.equal(okRes.caught, true);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.vacuousBaseline, false);

  const redBase = evalRun({ paintRatio: 0.2 }, { ...goodEval().checks, paintPass: false });
  const vacRes = assessCaseMutation(spec, redBase, mutCaught);
  assert.equal(vacRes.caught, false);
  assert.equal(vacRes.ok, false);
  assert.equal(vacRes.vacuousBaseline, true);

  const targetStillGreen = evalRun({ paintRatio: 0.01 }, goodEval().checks);
  const missRes = assessCaseMutation(spec, goodBase, targetStillGreen);
  assert.equal(missRes.caught, false);
  assert.equal(missRes.ok, false);
});

test('M501-16 assessCaseMutation：目标项红但整体 pass=true 或变异未 applied 都不算 caught', () => {
  const spec = MUTATION_SPECS.find((s) => s.targetCheck === 'blobPass');
  const base = evalRun({ blobMax: 10 }, goodEval().checks);
  const inconsistent = {
    metrics: { blobMax: 9999, degradedSnapshot: false },
    evaluation: { pass: true, checks: { ...goodEval().checks, blobPass: false }, reasons: [] },
    mutationApplied: true,
  };
  assert.equal(assessCaseMutation(spec, base, inconsistent).caught, false);
  const notApplied = evalRun({ blobMax: 9999 }, { ...goodEval().checks, blobPass: false });
  notApplied.mutationApplied = false;
  assert.equal(assessCaseMutation(spec, base, notApplied).caught, false);
});

test('M501-17 assessCaseMutation：degraded 特判基线与变异口径', () => {
  const spec = MUTATION_SPECS.find((s) => s.targetCheck === 'degraded');
  const base = evalRun({ degradedSnapshot: false, recall: 1 }, goodEval().checks);
  const mut = {
    metrics: { degradedSnapshot: true, recall: 1 },
    evaluation: {
      pass: false,
      checks: { ...goodEval().checks, degraded: true, recallPass: false, fabricatedPass: false, overlapPass: false },
      reasons: ['degraded'],
    },
    mutationApplied: true,
  };
  const r = assessCaseMutation(spec, base, mut);
  assert.equal(r.caught, true);
  assert.equal(r.ok, true);
  assert.equal(r.vacuousBaseline, false);

  const badBaseRecall = evalRun({ degradedSnapshot: false }, { ...goodEval().checks, recallPass: false });
  assert.equal(assessCaseMutation(spec, badBaseRecall, mut).vacuousBaseline, true);
  assert.equal(assessCaseMutation(spec, badBaseRecall, mut).caught, false);
});

test('M501-18 assessFlowMutation：基线 flow 绿 + 变异后 flow 红且有 reason 才 caught', () => {
  const spec = MUTATION_SPECS.find((s) => s.scope === 'flow');
  const ok = assessFlowMutation(spec, { flowPass: true, reason: null, stepsRun: 2 }, {
    flowPass: false, reason: '被 div#__mut_flow_blocker 遮挡', failed: ['flow'], stepsRun: 0,
  });
  assert.equal(ok.caught, true);
  assert.equal(ok.ok, true);
  assert.equal(ok.vacuousBaseline, false);
  assert.equal(ok.mutatedReason, '被 div#__mut_flow_blocker 遮挡');

  const vac = assessFlowMutation(spec, { flowPass: false, reason: 'baseline fail' }, {
    flowPass: false, reason: '被遮挡', failed: [],
  });
  assert.equal(vac.caught, false);
  assert.equal(vac.ok, false);
  assert.equal(vac.vacuousBaseline, true);

  const noReason = assessFlowMutation(spec, { flowPass: true }, { flowPass: false, reason: '' });
  assert.equal(noReason.caught, false);
});

test('M501-19 真实判官纯函数联动：computeRecall / computeMaskedPaintDiff + evaluateCaseGate 支撑非空洞判定', () => {
  const source = [{ text: '开始游戏', rect: [100, 100, 120, 30] }, { text: '模式选择', rect: [100, 200, 120, 30] }];
  const goodRendered = [
    { text: '开始游戏', rect: [100, 100, 120, 30], source: 'webgl' },
    { text: '模式选择', rect: [100, 200, 120, 30], source: 'webgl' },
  ];
  const dropOne = [goodRendered[1]];
  const recallGood = computeRecall(source, goodRendered);
  const recallDrop = computeRecall(source, dropOne);
  assert.equal(recallGood.recall, 1);
  assert.ok(recallDrop.recall < 0.98);

  const W = 100;
  const H = 100;
  const mkImg = (rgb) => {
    const data = new Uint8Array(W * H * 4);
    for (let i = 0; i < W * H; i += 1) {
      data[i * 4] = rgb[0]; data[i * 4 + 1] = rgb[1]; data[i * 4 + 2] = rgb[2]; data[i * 4 + 3] = 255;
    }
    return { width: W, height: H, data };
  };
  const orig = mkImg([10, 10, 10]);
  const blobImg = mkImg([10, 10, 10]);
  for (let y = 10; y < 30; y += 1) {
    for (let x = 10; x < 30; x += 1) {
      const o = (y * W + x) * 4;
      blobImg.data[o] = 255; blobImg.data[o + 1] = 0; blobImg.data[o + 2] = 255;
    }
  }
  const paintLocal = computeMaskedPaintDiff(orig, blobImg, [], { pixelThreshold: 16 });
  assert.ok(paintLocal.paintRatio < 0.08);
  assert.ok(paintLocal.blobMax > 50);

  const spec = MUTATION_SPECS.find((s) => s.targetCheck === 'recallPass');
  const baseEval = evaluateCaseGate({
    recall: recallGood.recall, fabricatedTexts: [], textOverlapCount: 0,
    paintRatio: 0, blobMax: 0, comparableRatio: 1, degradedSnapshot: false,
  });
  const mutEval = evaluateCaseGate({
    recall: recallDrop.recall, fabricatedTexts: [], textOverlapCount: 0,
    paintRatio: 0, blobMax: 0, comparableRatio: 1, degradedSnapshot: false,
  });
  const r = assessCaseMutation(spec, { metrics: { degradedSnapshot: false }, evaluation: baseEval, mutationApplied: true }, {
    metrics: { degradedSnapshot: false }, evaluation: mutEval, mutationApplied: true,
  });
  assert.equal(baseEval.pass, true);
  assert.equal(mutEval.pass, false);
  assert.equal(r.caught, true);
});

test('M501-20 源码不包含 eval( 与 new Function(', () => {
  const src = fs.readFileSync(TOOL_PATH, 'utf8');
  const n1 = 'ev' + 'al(';
  const n2 = 'new Fun' + 'ction(';
  assert.equal(src.includes(n1), false);
  assert.equal(src.includes(n2), false);
});

test('M501-21 动态 import 无副作用：干净无 node_modules 临时目录子进程可加载并立即退出', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mut-gate-clean-import-'));
  try {
    const url = pathToFileURL(TOOL_PATH).href;
    const script = `import(${JSON.stringify(url)}).then((m) => { console.log('LOADED', m.MUTATION_SPECS.length); }).catch((e) => { console.error(e); process.exit(9); });`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: tmp,
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(r.status, 0, `子进程应自行退出 exit 0，实得 status=${r.status} stderr=${r.stderr}`);
    assert.ok(String(r.stdout).includes('LOADED 15'), String(r.stdout));
    assert.deepEqual(fs.readdirSync(tmp), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M501-22 HTTP 包装服务：仅在 __mut query 命中时注入对应脚本、防目录穿越、非目标路径原样返回', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mut-gate-http-'));
  let server = null;
  try {
    fs.mkdirSync(path.join(tmp, 'audit', 'demo'), { recursive: true });
    const html = '<!doctype html><html><head></head><body><div>hello</div></body></html>';
    fs.writeFileSync(path.join(tmp, 'audit', 'demo', 'index.html'), html, 'utf8');
    fs.writeFileSync(path.join(tmp, 'asset.json'), '{"ok":1}', 'utf8');
    server = await startMutationServer(tmp);

    const plain = await httpGet(`${server.url}/audit/demo/index.html`);
    assert.equal(plain.status, 200);
    assert.equal(plain.body, html);

    const flow = await httpGet(`${server.url}/audit/demo/index.html?__mut=flow-click-blocked`);
    assert.equal(flow.status, 200);
    assert.ok(flow.body.includes('__mut_flow_blocker'));
    assert.ok(flow.body.includes('<script>'));
    assert.ok(flow.body.includes('</body>'));

    const blob = await httpGet(`${server.url}/audit/demo/index.html?__mut=large-color-blob`);
    assert.ok(blob.body.includes('__mut_blob_big'));
    assert.ok(blob.body.includes('"large-color-blob"'));
    assert.equal(blob.body.includes(')("flow-click-blocked")'), false);

    const unknown = await httpGet(`${server.url}/audit/demo/index.html?__mut=not-a-spec`);
    assert.equal(unknown.body, html);

    const otherDoc = await httpGet(`${server.url}/asset.json?__mut=large-color-blob`);
    assert.equal(otherDoc.status, 200);
    assert.equal(otherDoc.body, '{"ok":1}');

    const traversal = await httpGet(`${server.url}/..%2f..%2fetc%2fpasswd`);
    assert.ok(traversal.status === 403 || traversal.status === 404, `实得 ${traversal.status}`);

    const injected = injectMutationIntoHtml(html, 'overlap-pair');
    assert.ok(injected.includes('overlap-pair'));
    assert.equal(injectMutationIntoHtml(html, 'bogus'), html);
  } finally {
    if (server) await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M501-23 resolveOriginalEntryRel 未被本工具改动（从 main-screen-gate 只读引用可用）', () => {
  assert.equal(typeof resolveOriginalEntryRel, 'function');
  assert.ok(HERE.endsWith(path.join('test', 'visual-regression')));
});

function runEvalWithNewMetrics(metricsOverride) {
  const base = {
    recall: 1, fabricatedTexts: [], textOverlapCount: 0,
    paintRatio: 0.001, blobMax: 10, comparableRatio: 0.95,
    degradedSnapshot: false, flatTextCount: 0, duplicateRenderedCount: 0, badgeClickable: true,
    ...metricsOverride,
  };
  return { metrics: base, evaluation: evaluateCaseGate(base), mutationApplied: true };
}

test('M492 CP3-01 新增 3 个 case 变异 spec 合法且 targetCheck 各不相同', () => {
  const ids = ['flat-box-over-text', 'duplicate-rendered-item', 'badge-occluded-by-layer'];
  const checks = ['textInkPass', 'duplicateTextPass', 'badgePass'];
  for (let i = 0; i < ids.length; i += 1) {
    const s = MUTATION_SPECS.find((x) => x.id === ids[i]);
    assert.ok(s, `缺少 ${ids[i]}`);
    assert.equal(s.scope, 'case');
    assert.equal(s.targetCheck, checks[i]);
    assert.equal(Object.isFrozen(s), true);
    assert.ok(s.title.length > 0);
    const inj = injectMutationIntoHtml('<html><body></body></html>', ids[i]);
    assert.ok(inj.includes(ids[i]) && inj.includes('<script>'));
  }
  const defaultGamesRunCount = ['boxhead', 'random-dice']
    .reduce((acc, g) => acc + MUTATION_SPECS.filter((s) => s.scope === 'case').length, 0)
    + MUTATION_SPECS.filter((s) => s.scope === 'flow').length * 2;
  // 14 个 case spec × 2 款 + 1 个 flow spec × 2 款 = 30（AIR1 4 spec 含 2 个共用 air1TextPass）
  assert.equal(defaultGamesRunCount, 30);
});

test('M492 CP3-02 textInkPass 变异非空洞：flatTextCount 0→1 使 textInkPass true→false 且 pass true→false，assessCaseMutation 判 caught', () => {
  const spec = MUTATION_SPECS.find((s) => s.targetCheck === 'textInkPass');
  const base = runEvalWithNewMetrics({ flatTextCount: 0 });
  const mut = runEvalWithNewMetrics({ flatTextCount: 1, flatTextSamples: [{ text: '开始游戏' }] });
  assert.equal(base.evaluation.checks.textInkPass, true);
  assert.equal(base.evaluation.pass, true);
  assert.equal(mut.evaluation.checks.textInkPass, false);
  assert.equal(mut.evaluation.pass, false);
  const verdict = assessCaseMutation(spec, base, mut);
  assert.equal(verdict.caught, true);
  assert.equal(verdict.vacuousBaseline, false);
  assert.equal(verdict.baselineTargetPass, true);
  assert.equal(verdict.mutatedTargetPass, true, 'assessCaseMutation 的 mutatedTargetPass 字段表示目标检查已变红（===false）');

  const badBase = runEvalWithNewMetrics({ flatTextCount: 2 });
  const vac = assessCaseMutation(spec, badBase, mut);
  assert.equal(vac.vacuousBaseline, true);
  assert.equal(vac.caught, false);
  assert.equal(buildMutationSummary([{ ...verdict, game: 'boxhead' }]).pass, true);
});

test('M492 CP3-03 duplicateTextPass 变异非空洞：duplicateRenderedCount 0→1 使 duplicateTextPass true→false', () => {
  const spec = MUTATION_SPECS.find((s) => s.targetCheck === 'duplicateTextPass');
  const base = runEvalWithNewMetrics({ duplicateRenderedCount: 0 });
  const mut = runEvalWithNewMetrics({ duplicateRenderedCount: 1, duplicateRenderedSamples: ['随机骰子'] });
  assert.equal(base.evaluation.checks.duplicateTextPass, true);
  assert.equal(mut.evaluation.checks.duplicateTextPass, false);
  assert.equal(mut.evaluation.pass, false);
  const verdict = assessCaseMutation(spec, base, mut);
  assert.equal(verdict.caught, true);
  assert.equal(verdict.vacuousBaseline, false);
  assert.equal(assessCaseMutation(spec, runEvalWithNewMetrics({ duplicateRenderedCount: 1 }), mut).caught, false);
});

test('AIR1-MUT-01 AIR1 spec 合法性：4 个新 spec 冻结、adapterKind=air1、可注入', () => {
  const expected = [
    ['air1-no-ready', 'air1BootPass'],
    ['air1-renderedtext-missing', 'air1TextPass'],
    ['air1-fabricated', 'air1TextPass'],
    ['air1-blank-canvas', 'air1PixelPass'],
  ];
  for (const [id, target] of expected) {
    const s = MUTATION_SPECS.find((x) => x.id === id);
    assert.ok(s, `缺少 ${id}`);
    assert.equal(s.scope, 'case');
    assert.equal(s.targetCheck, target);
    assert.equal(s.adapterKind, 'air1');
    assert.equal(Object.isFrozen(s), true);
    assert.ok(s.title.length > 0);
    const inj = injectMutationIntoHtml('<html><body></body></html>', id);
    assert.ok(inj.includes(id) && inj.includes('<script>'), `${id} 须可注入`);
  }
  // 旧 overlay spec 不带 adapterKind（零回归）
  for (const s of MUTATION_SPECS) {
    if (!s.id.startsWith('air1-')) assert.equal(s.adapterKind, undefined, `${s.id} 不得带 adapterKind`);
  }
});

test('AIR1-MUT-02 assessCaseMutation AIR1 非空洞：air1 基线绿+变异红才 caught，overlay 基线 vacuous', () => {
  const spec = MUTATION_SPECS.find((s) => s.id === 'air1-no-ready');
  const air1Checks = (overrides = {}) => ({
    ...goodEval().checks,
    air1BootPass: true, air1TextPass: true, air1PixelPass: true, air1FlowPass: true,
    ...overrides,
  });
  const base = {
    metrics: { adapterKind: 'air1', degradedSnapshot: false },
    evaluation: { pass: true, checks: air1Checks(), reasons: [] },
    mutationApplied: true,
  };
  const mut = {
    metrics: { adapterKind: 'air1', degradedSnapshot: false, bootError: 'dataset 非 ready' },
    evaluation: { pass: false, checks: air1Checks({ air1BootPass: false }), reasons: ['boot'] },
    mutationApplied: true,
  };
  const ok = assessCaseMutation(spec, base, mut);
  assert.equal(ok.caught, true);
  assert.equal(ok.vacuousBaseline, false);

  // overlay 基线（无 air1 键）→ vacuous，不冒充抓到
  const overlayBase = {
    metrics: { degradedSnapshot: false },
    evaluation: { pass: true, checks: goodEval().checks, reasons: [] },
    mutationApplied: true,
  };
  const vac = assessCaseMutation(spec, overlayBase, mut);
  assert.equal(vac.caught, false);
  assert.equal(vac.vacuousBaseline, true);

  // 变异后仍绿 → 不算 caught
  const stillGreen = {
    metrics: { adapterKind: 'air1', degradedSnapshot: false },
    evaluation: { pass: true, checks: air1Checks(), reasons: [] },
    mutationApplied: true,
  };
  assert.equal(assessCaseMutation(spec, base, stillGreen).caught, false);
});

test('AIR1-MUT-03 真实判官联动：evaluateCaseGate AIR1 三门（boot/text/pixel）删断言即转红', () => {
  const specBoot = MUTATION_SPECS.find((s) => s.id === 'air1-no-ready');
  const specText = MUTATION_SPECS.find((s) => s.id === 'air1-renderedtext-missing');
  const specFab = MUTATION_SPECS.find((s) => s.id === 'air1-fabricated');
  const specPix = MUTATION_SPECS.find((s) => s.id === 'air1-blank-canvas');
  const good = () => ({
    adapterKind: 'air1', bootPrecheckPass: true, bootError: null, auditPageErrors: [],
    recall: 1, fabricatedTexts: [], textOverlapCount: 0, duplicateRenderedCount: 0,
    emptyRenderedText: false, degradedSnapshot: false, pageErrorsAfterClick: 0,
    air1PixelDiff: { pass: true, reasons: [], diffRatio: 0.001 }, air1FlowPass: true,
  });
  const wrap = (m) => ({ metrics: m, evaluation: evaluateCaseGate(m), mutationApplied: true });
  const base = wrap(good());
  assert.equal(base.evaluation.pass, true);

  const mutBoot = wrap({ ...good(), bootPrecheckPass: false, bootError: 'dataset 非 ready' });
  assert.equal(assessCaseMutation(specBoot, base, mutBoot).caught, true);

  const mutText = wrap({ ...good(), emptyRenderedText: true, degradedSnapshot: true, recall: 0 });
  assert.equal(assessCaseMutation(specText, base, mutText).caught, true);

  const mutFab = wrap({ ...good(), fabricatedTexts: [{ text: '夔鼍赑屃魑魅AIR1' }] });
  assert.equal(mutFab.evaluation.checks.air1TextPass, false);
  assert.equal(assessCaseMutation(specFab, base, mutFab).caught, true);

  const mutPix = wrap({ ...good(), air1PixelDiff: null });
  assert.equal(assessCaseMutation(specPix, base, mutPix).caught, true);

  // 基线本身红 → vacuous（门有牙但基线空洞不算抓到）
  const redBase = wrap({ ...good(), bootPrecheckPass: false });
  assert.equal(assessCaseMutation(specBoot, redBase, mutBoot).vacuousBaseline, true);
});

test('M492 CP3-04 badgePass 变异非空洞：badgeClickable true→false 使 badgePass true→false', () => {
  const spec = MUTATION_SPECS.find((s) => s.targetCheck === 'badgePass');
  const base = runEvalWithNewMetrics({ badgeClickable: true });
  const mut = runEvalWithNewMetrics({ badgeClickable: false, badgeClickHitTag: 'DIV' });
  assert.equal(base.evaluation.checks.badgePass, true);
  assert.equal(mut.evaluation.checks.badgePass, false);
  assert.equal(mut.evaluation.pass, false);
  const verdict = assessCaseMutation(spec, base, mut);
  assert.equal(verdict.caught, true);
  assert.equal(verdict.vacuousBaseline, false);
  assert.equal(buildMutationSummary([
    verdict && { game: 'boxhead', id: verdict.id, targetCheck: verdict.targetCheck, caught: verdict.caught, ok: verdict.ok, vacuousBaseline: verdict.vacuousBaseline },
  ]).pass, true);
});
