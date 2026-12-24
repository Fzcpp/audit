#!/usr/bin/env node
/**
 * 在腾讯云 audit-tencent 上执行的 golden-compare 真实 Chromium 自检套件（由 run-remote-selftest.mjs 上传并调用）。
 * 绝不部署在 typora 目录内；所有产物只写 `--workdir`（`~/audit-work/m57-golden-cmp/`）下的 `results/`。
 *
 * 资源纪律：
 *  - 全程只启动 **1 个 Chromium**；
 *  - 每次渲染使用独立 `context`（`browser.newContext`），用完立即 `await context.close()`；
 *  - 整个套件结束（含异常路径）在 `finally` 里 `await browser.close()` 并关闭本地静态服务器；
 *  - 禁用一切 CSS animation / transition，保证帧稳定。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { evaluateGolden } from './compare-metrics.mjs';
import { pageCollectBoxes, pageApplyPerturb, createStaticServer, runCompare } from './run-golden-compare.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = { workdir: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--workdir') out.workdir = path.resolve(argv[++i]);
  }
  return out;
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8').replace(/\r\n?/g, '\n'));
}

function writeJson(p, value) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function loadDeps() {
  const req = createRequire('/opt/audit-runner-tools/package.json');
  const pixelmatchMod = req('pixelmatch');
  const { PNG } = req('pngjs');
  const { chromium } = req('playwright');
  return {
    pixelmatch: typeof pixelmatchMod === 'function' ? pixelmatchMod : pixelmatchMod.default,
    PNG,
    chromium,
  };
}

async function renderCase(browser, serverUrl, caseId, viewport, perturb, clicks = []) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  const errors = [];
  try {
    const page = await context.newPage();
    page.on('pageerror', (err) => errors.push(String(err && err.message ? err.message : err)));
    await page.goto(`${serverUrl}/cases/${caseId}/index.html`, { waitUntil: 'load', timeout: 30000 });
    await page.evaluate(() => (document.fonts ? document.fonts.ready : Promise.resolve()));
    await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important}' });
    for (const [x, y] of clicks) {
      await page.mouse.click(x, y);
      await page.waitForTimeout(80);
    }
    await page.waitForTimeout(200);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    const beforePerturb = await page.evaluate(pageCollectBoxes, { forceDom: true, includeTextRects: true });

    if (perturb && perturb.kind !== 'none') {
      await page.evaluate(pageApplyPerturb, perturb);
      await page.waitForTimeout(150);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }

    const afterPerturb = await page.evaluate(pageCollectBoxes, { forceDom: true, includeTextRects: true });
    const shot = await page.screenshot({ type: 'png' });
    const png = PNG_SYNC.sync.read(shot);
    return {
      png: { width: png.width, height: png.height, data: png.data },
      pngBuffer: shot,
      nodesBefore: beforePerturb.nodes,
      nodes: afterPerturb.nodes,
      errors,
      perturbResult: perturb && perturb.kind !== 'none' ? { kind: perturb.kind } : { kind: 'none' },
    };
  } finally {
    await context.close();
  }
}

let PNG_SYNC = null;

export async function runSuite(workdir) {
  const deps = loadDeps();
  PNG_SYNC = deps.PNG;
  const resultsDir = path.join(workdir, 'results');
  fs.mkdirSync(resultsDir, { recursive: true });
  const server = await createStaticServer([workdir]);

  const caseDefs = [
    {
      id: 'flex-button-zfill',
      label: '圆角渐变填充按钮 + ::before 伪元素 + 文本',
      perturbSelector: '#panel',
      hideSelector: '.card#panel',
      shiftSelector: '#panel',
      translateSelector: '.fbtn#nested',
    },
    {
      id: 'hud-topbar-row',
      label: 'HUD 顶栏（圆角边框渐变卡片 + 中文/数字文本 + 图标按钮）',
      perturbSelector: '.hud-stats',
      hideSelector: '#coins',
      shiftSelector: '.stat-main',
      translateSelector: '.stat-main',
    },
    {
      id: 'ui-controls',
      label: 'UI 控件集（圆角按钮/开关/标签页/进度条/复选框/徽标 + 文本）',
      perturbSelector: '.switch.is-on',
      hideSelector: '.badge',
      shiftSelector: '.btn.primary',
      translateSelector: '.btn.primary',
    },
  ];

  const report = {
    schema: 'audit-golden-compare/remote-selftest/v1',
    startedAt: new Date().toISOString(),
    platform: `${process.platform} ${process.arch} node=${process.version}`,
    serverUrl: server.url,
    cases: [],
    cliChecks: [],
  };

  let browser = null;
  try {
    browser = await deps.chromium.launch({ headless: true });
    report.browserVersion = browser.version();

    for (const def of caseDefs) {
      const goldenPath = path.join(workdir, 'golden', `${def.id}.json`);
      const golden = fs.existsSync(goldenPath) ? readJson(goldenPath) : null;
      const viewport = (golden && golden.viewport) || { width: 800, height: 600 };
      const caseDir = path.join(resultsDir, def.id);
      fs.mkdirSync(caseDir, { recursive: true });

      // 1. 原版 Chrome 参考渲染（参考图 + 参考盒表）
      const refRender = await renderCase(browser, server.url, def.id, viewport, { kind: 'none' });
      const refPngPath = path.join(caseDir, 'chrome-reference.png');
      fs.writeFileSync(refPngPath, refRender.pngBuffer);
      writeJson(path.join(caseDir, 'chrome-reference-boxes.json'), { nodes: refRender.nodes });

      // 2. 正例：全新 context 原样重渲染（模拟正常 IR 候选页，无扰动）
      const posRender = await renderCase(browser, server.url, def.id, viewport, { kind: 'none' });
      const posPngPath = path.join(caseDir, 'candidate-positive.png');
      fs.writeFileSync(posPngPath, posRender.pngBuffer);
      const posBoxesPath = path.join(caseDir, 'candidate-positive-boxes.json');
      writeJson(posBoxesPath, { nodes: posRender.nodes });

      // 3. 负例列表（每次全新 context，用完即关）
      const negatives = [
        {
          key: 'neg1-translateY-1.2px',
          desc: `目标 ${def.translateSelector} 注入 CSS transform: translateY(1.2px)（视觉位移，盒 layout 不变）`,
          perturb: { kind: 'translateY', px: 1.2, selector: def.translateSelector },
          expectedReasonsAny: ['paint', 'blob', 'ink', 'ink-mass'],
        },
        {
          key: 'neg2-translateX-4px',
          desc: `目标 ${def.translateSelector} 注入 CSS transform: translateX(4px)（视觉位移，盒 layout 不变）`,
          perturb: { kind: 'translateX', px: 4, selector: def.translateSelector },
          expectedReasonsAny: ['paint', 'blob', 'ink', 'rects'],
        },
        {
          key: 'neg2b-layout-left-4px',
          desc: `目标 ${def.shiftSelector} 注入 position:relative; left:4px（布局盒偏移 4px）`,
          perturb: { kind: 'shiftChild', dx: 4, selector: def.shiftSelector },
          expectedReasonsAny: ['rects'],
          expectedReasonRequired: 'rects',
        },
        {
          key: 'neg3a-hide-child',
          desc: `隐藏子元素 ${def.hideSelector}（display:none；DOM 节点仍在但几何归零）`,
          perturb: { kind: 'hide', selector: def.hideSelector },
          expectedReasonsAny: ['paint', 'blob', 'ink', 'ink-mass', 'rects'],
        },
        {
          key: 'neg3b-remove-child',
          desc: `从 DOM 删除子元素 ${def.hideSelector}（IR 漏画节点 → structure / onlyReference 非零）`,
          perturb: { kind: 'remove', selector: def.hideSelector },
          expectedReasonsAny: ['structure'],
          expectedReasonRequired: 'structure',
        },
      ];

      const negResults = [];
      for (const neg of negatives) {
        const r = await renderCase(browser, server.url, def.id, viewport, neg.perturb);
        const pngFile = path.join(caseDir, `${neg.key}.png`);
        const boxesFile = path.join(caseDir, `${neg.key}-boxes.json`);
        fs.writeFileSync(pngFile, r.pngBuffer);
        writeJson(boxesFile, { nodes: r.nodes });

        // 比较基准：新鲜 Chrome 原版参考图 refRender.png + 参考盒表 refRender.nodes（同浏览器同上下文隔离）
        const evalRes = evaluateGolden({
          golden: { ...(golden || {}), nodes: refRender.nodes },
          referencePng: refRender.png,
          actualPng: r.png,
          candidateBoxes: { nodes: r.nodes },
          pixelmatch: deps.pixelmatch,
          mode: 'golden',
          text: true,
          requireBoxes: true,
          errors: r.errors,
          // DOM 候选无 typora renderer 的 shape 表，shapeScale 为空即不启用「行宽差」豁免（更严）
          shape: [],
        });

        // 同时算官方 `conformance-typora` 结构（mode=conformance：textRects 取候选 runtime 表，DOM 采集下即非空）
        const conformanceModeEval = evaluateGolden({
          golden: { ...(golden || {}), nodes: refRender.nodes },
          referencePng: refRender.png,
          actualPng: r.png,
          candidateBoxes: { nodes: r.nodes },
          pixelmatch: deps.pixelmatch,
          mode: 'conformance',
          text: true,
          requireBoxes: true,
          shape: [],
        });
        const refComparable = refRender.nodes.filter((n) => n.path && !n.path.includes('::') && Array.isArray(n.layout));
        const gotByPath = new Map(r.nodes.map((n) => [n.path, n]));
        let legacy3pxBoxMismatches = 0;
        for (const gn of refComparable) {
          const gnGot = gotByPath.get(gn.path);
          if (!gnGot || !Array.isArray(gnGot.layout)) continue;
          let delta = 0;
          for (let i = 0; i < 4; i++) delta = Math.max(delta, Math.abs(gn.layout[i] - gnGot.layout[i]));
          if (delta > 3) legacy3pxBoxMismatches += 1;
        }

        const caughtExpected = neg.expectedReasonRequired
          ? evalRes.reasons.includes(neg.expectedReasonRequired)
          : neg.expectedStructureOrPaint
            ? (evalRes.reasons.includes('structure') || evalRes.reasons.includes('paint') || evalRes.reasons.includes('blob'))
            : neg.expectedReasonsAny.some((reason) => evalRes.reasons.includes(reason));

        // 模拟官方 conformance-typora 调用 render-golden 时 --golden 传 out/runtime 表（无 textRects）：
        // ink 循环 (render-golden:250) 遍历 --golden 表 textRects → 恒为空 → shiftWorst=0；
        // mask() 读同一 --golden 表 textRects → 文字像素不遮罩，只靠强梯度 edge 涂白。
        const runtimeLikeTable = { nodes: r.nodes.map((n) => ({ ...n, textRects: [] })) };
        const officialRuntimeStyle = evaluateGolden({
          golden: { ...(golden || {}), nodes: refRender.nodes },
          referencePng: refRender.png,
          actualPng: r.png,
          candidateBoxes: { nodes: r.nodes.map((n) => ({ ...n, textRects: [] })) },
          pixelmatch: deps.pixelmatch,
          mode: 'conformance',
          text: true,
          requireBoxes: true,
          shape: [],
        });
        void runtimeLikeTable;

        negResults.push({
          officialConformanceRuntimeTableLike: {
            pass: officialRuntimeStyle.pass,
            reasons: officialRuntimeStyle.reasons,
            paint: officialRuntimeStyle.metrics.paint,
            blob: officialRuntimeStyle.metrics.blob,
            ink: officialRuntimeStyle.metrics.ink,
            inkMass: officialRuntimeStyle.metrics.inkMass,
          },
          key: neg.key,
          desc: neg.desc,
          pass: evalRes.pass,
          reasons: evalRes.reasons,
          metrics: evalRes.metrics,
          legacy3pxWouldPassCount: evalRes.boxes ? evalRes.boxes.legacy3pxWouldPass.length : 0,
          legacy3pxWouldPassPaths: evalRes.boxes ? evalRes.boxes.legacy3pxWouldPass.map((x) => x.path) : [],
          rejectedByAudit: !evalRes.pass,
          caughtExpectedCheck: caughtExpected,
          expectedReasonsAny: neg.expectedReasonsAny,
          requiredReason: neg.expectedReasonRequired || null,
          // 对照官方 3px 盒容差会不会放过盒差
          onlyReferenceAfterHide: evalRes.metrics.onlyReference,
          onlyAdaptedAfterHide: evalRes.metrics.onlyAdapted,
          legacyConformanceModeReasons: conformanceModeEval.reasons,
          artifacts: { png: path.relative(workdir, pngFile), boxes: path.relative(workdir, boxesFile) },
          legacy3pxBoxMismatches,
        });
      }

      // 4. 正例评估（同时对照「新鲜 Chrome 参考」与「持久化黄金 golden/<id>.json + 盒表」）
      const posEvalFresh = evaluateGolden({
        golden: { ...(golden || {}), nodes: refRender.nodes },
        referencePng: refRender.png,
        actualPng: posRender.png,
        candidateBoxes: { nodes: posRender.nodes },
        pixelmatch: deps.pixelmatch,
        mode: 'golden',
        text: true,
        requireBoxes: true,
        errors: posRender.errors,
        shape: [],
      });

      let posVsPersistedGolden = null;
      if (golden) {
        posVsPersistedGolden = evaluateGolden({
          golden,
          referencePng: refRender.png,
          actualPng: posRender.png,
          candidateBoxes: { nodes: posRender.nodes },
          pixelmatch: deps.pixelmatch,
          mode: 'golden',
          text: true,
          requireBoxes: true,
          errors: posRender.errors,
          shape: [],
        });
      }

      // 5. 用 CLI 离线模式真实子进程跑一遍（--reference / --candidate / --boxes / --out）
      // 组合 golden 文件：viewport 与 nodes 均来自本机同一次 Chrome 采集，保证 golden 来源单一环境（H3）。
      const combinedGolden = { ...(golden || {}), viewport, nodes: refRender.nodes };
      const combinedGoldenPath = path.join(caseDir, 'chrome-golden.json');
      writeJson(combinedGoldenPath, combinedGolden);

      const runCli = (tag, candPng, boxesPath, goldenFile, extra = []) => {
        const outFile = path.join(caseDir, `cli-${tag}-report.json`);
        let exitCode = 0;
        let stdout = '';
        try {
          stdout = execFileSync(process.execPath, [
            path.join(__dirname, 'run-golden-compare.mjs'),
            '--reference', refPngPath,
            '--golden', goldenFile,
            '--candidate', candPng,
            '--boxes', boxesPath,
            '--mode', 'golden',
            '--out', outFile,
            ...extra,
          ], {
            encoding: 'utf8',
            env: {
              ...process.env,
              PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/audit-runner-tools/ms-playwright',
              NODE_PATH: process.env.NODE_PATH || '/opt/audit-runner-tools/node_modules',
            },
          });
        } catch (err) {
          exitCode = err.status ?? 1;
          stdout = String(err.stdout || '') + String(err.stderr || '');
        }
        report.cliChecks.push({ id: def.id, tag, exitCode, stdout: stdout.trim(), reportFile: path.relative(workdir, outFile) });
        return exitCode;
      };

      runCli('positive', posPngPath, posBoxesPath, combinedGoldenPath);
      const firstNeg = negResults[0];
      if (firstNeg) {
        runCli(firstNeg.key, path.join(caseDir, `${firstNeg.key}.png`), path.join(caseDir, `${firstNeg.key}-boxes.json`), combinedGoldenPath);
      }

      report.cases.push({
        id: def.id,
        label: def.label,
        viewport,
        nodeCount: refRender.nodes.length,
        goldenLinesCount: golden ? golden.nodes.reduce((n, x) => n + ((x.lines && x.lines.length) || 0), 0) : null,
        positive: {
          pass: posEvalFresh.pass,
          reasons: posEvalFresh.reasons,
          metrics: posEvalFresh.metrics,
          againstPersistedGoldenMetadata: posVsPersistedGolden ? {
            pass: posVsPersistedGolden.pass,
            reasons: posVsPersistedGolden.reasons,
            metrics: posVsPersistedGolden.metrics,
          } : null,
        },
        negatives: negResults,
        allNegativesRejected: negResults.every((n) => n.rejectedByAudit),
        allNegativesCaughtExpected: negResults.every((n) => n.caughtExpectedCheck),
        artifacts: {
          referencePng: path.relative(workdir, refPngPath),
          positivePng: path.relative(workdir, posPngPath),
          referenceSha256: crypto.createHash('sha256').update(refRender.pngBuffer).digest('hex'),
          positiveSha256: crypto.createHash('sha256').update(posRender.pngBuffer).digest('hex'),
        },
      });
    }
  } finally {
    if (browser) await browser.close();
    await server.close();
  }

  // browser 已关闭，串行测试 CLI `--capture-url` + `--candidate-boxes-from-page` 端到端（每次独立调用，
  // runCompare 内部自启自关 Chromium，保证同一时刻最多 1 个 Chromium 实例）。
  server.url = server.url;
  const captureChecks = [];
  const captureServer = await createStaticServer([workdir]);
  try {
    const firstCase = caseDefs[0].id;
    const captureUrl = `${captureServer.url}/cases/${firstCase}/index.html`;
    const outPos = path.join(resultsDir, firstCase, 'cli-capture-positive.json');
    const outNeg = path.join(resultsDir, firstCase, 'cli-capture-neg-shift.json');
    const common = {
      captureUrl,
      candidateBoxesFromPage: true,
      boxesFromDom: true,
      text: true,
      requireBoxes: true,
      mode: 'golden',
      golden: path.join(resultsDir, firstCase, 'chrome-golden.json'),
      reference: path.join(resultsDir, firstCase, 'chrome-reference.png'),
      waitMs: 200,
      deps,
    };
    const posCap = await runCompare({ ...common, perturb: { kind: 'none' }, out: outPos });
    const negCap = await runCompare({ ...common, perturb: { kind: 'shiftChild', dx: 4, selector: '.fbtn#direct' }, out: outNeg });
    captureChecks.push({
      caseId: firstCase,
      url: captureUrl,
      positive: { pass: posCap.report.pass, reasons: posCap.report.reasons, metrics: posCap.report.metrics, expectPass: true, ok: posCap.report.pass === true },
      negativeShift4px: { pass: negCap.report.pass, reasons: negCap.report.reasons, metrics: negCap.report.metrics, expectPass: false, ok: negCap.report.pass === false },
    });
  } finally {
    await captureServer.close();
  }

  report.captureUrlChecks = captureChecks;
  report.finishedAt = new Date().toISOString();
  report.overallPass = report.cases.length > 0
    && report.cases.every((c) => c.positive.pass && c.allNegativesRejected && c.allNegativesCaughtExpected)
    && captureChecks.every((c) => c.positive.ok && c.negativeShift4px.ok);
  writeJson(path.join(workdir, 'remote-results.json'), report);
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cfg = parseArgs(process.argv.slice(2));
  runSuite(cfg.workdir)
    .then((r) => {
      console.log(JSON.stringify({ overallPass: r.overallPass, browserVersion: r.browserVersion, cases: r.cases.map((c) => ({ id: c.id, positive: c.positive.pass, allNegRejected: c.allNegativesRejected, allCaughtExpected: c.allNegativesCaughtExpected, posMetrics: c.positive.metrics, negReasons: c.negatives.map((n) => ({ key: n.key, pass: n.pass, reasons: n.reasons, maxBoxDelta: n.metrics.maxBoxDeltaPx, paint: n.metrics.paint, blob: n.metrics.blob, ink: n.metrics.ink })) })) }, null, 2));
      process.exitCode = r.overallPass ? 0 : 1;
    })
    .catch((err) => {
      console.error(err && err.stack ? err.stack : String(err));
      process.exitCode = 2;
    });
}
