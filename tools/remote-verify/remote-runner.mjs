import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createStaticServer } from './static-server.mjs';
import { compareBoxSnapshots, parseNodeTestSummary } from './lib/common.mjs';

const RUNNER_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(RUNNER_DIR, '..', '..');

const PLAYWRIGHT_CANDIDATES = [
  '/opt/audit-runner-tools/node_modules/playwright',
  '/opt/audit-runner-tools/node_modules/playwright-core',
  'playwright',
];

const CHROMIUM_EXECUTABLE = process.env.M84_CHROMIUM_PATH
  || '/opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome';
const PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH
  || '/opt/audit-runner-tools/ms-playwright';

function runCmd(command, args, options = {}) {
  const started = Date.now();
  const res = spawnSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeoutMs || 240000,
    cwd: options.cwd || AUDIT_ROOT,
    env: options.env || process.env,
  });
  return {
    exitCode: res.status,
    signal: res.signal || null,
    error: res.error ? String(res.error.message || res.error) : null,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    durationMs: Date.now() - started,
  };
}

function readPackageLicenseSummary(pkg, { fontLicenseOverride = null } = {}) {
  const copyrightPath = path.join('/usr/share/doc', pkg, 'copyright');
  if (!fs.existsSync(copyrightPath)) return { licenseId: 'unknown', copyrightSummary: null, fontLicenseNote: null };
  try {
    const text = fs.readFileSync(copyrightPath, 'utf8');
    const licenseMatches = Array.from(text.matchAll(/^License:\s*(.+)$/gm)).map((m) => m[1].trim());
    const copyrightMatch = text.match(/^Copyright:\s*(.+)$/m);
    return {
      licenseId: fontLicenseOverride || licenseMatches.find((l) => /MIT|Apache|OFL|Bitstream|GPL|IPA/i.test(l)) || licenseMatches[0] || 'see copyright file',
      licenseIds: Array.from(new Set(licenseMatches)).slice(0, 6),
      copyrightSummary: copyrightMatch ? copyrightMatch[1].trim().slice(0, 120) : null,
      fontLicenseNote: fontLicenseOverride ? `${fontLicenseOverride} (font files license per Debian copyright first License paragraph; debian/* packaging scripts are GPL-3+)` : null,
    };
  } catch {
    return { licenseId: 'unknown', copyrightSummary: null, fontLicenseNote: null };
  }
}

function dpkgVersion(pkg) {
  const r = spawnSync('dpkg-query', ['-W', '-f=${Version}', pkg], { encoding: 'utf8', timeout: 10000 });
  return r.status === 0 ? String(r.stdout || '').trim() : null;
}

function buildFontCandidates() {
  return [
    {
      key: 'dejavu-sans',
      candidates: ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'],
      pkg: 'fonts-dejavu-core',
      cssFamily: 'M84VerifyDejaVuSans',
      faceIndex: 0,
      samples: [
        { label: 'latin-plain', text: 'Hello World 12345', perChar: true },
        { label: 'latin-kern', text: 'AVATAR To Wa.', perChar: true },
        { label: 'mixed-ascii', text: 'Score: 1280 / HP 100%', perChar: true },
        {
          label: 'wrap-180',
          text: 'The quick brown fox jumps over the lazy dog and runs through the forest.',
          wrap: true,
          wrapWidthPx: 180,
        },
        {
          label: 'wrap-140',
          text: 'Elves and dwarves forged rings of power in the ancient mountain halls.',
          wrap: true,
          wrapWidthPx: 140,
        },
      ],
    },
    {
      key: 'noto-sans-cjk',
      candidates: ['/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'],
      pkg: 'fonts-noto-cjk',
      fontLicenseOverride: 'SIL-1.1 (SIL Open Font License 1.1)',
      cssFamily: 'Noto Sans CJK SC',
      fontFaceAliasFamily: 'M84VerifyNotoSansCJK',
      faceIndex: 2,
      samples: [
        { label: 'zh-battle', text: '圣水 4/10 经典卡组', perChar: true },
        { label: 'zh-longer', text: '皇家巨人卡组搭配与圣水管理技巧', perChar: true },
        { label: 'zh-mixed', text: 'Level 11 圣水消耗 4.0 经典卡组', perChar: true },
        {
          label: 'wrap-160',
          text: '圣水四费经典卡组搭配思路与对战节奏分析巨人推进时保留小法术',
          wrap: true,
          wrapWidthPx: 160,
        },
        {
          label: 'wrap-210',
          text: '经典卡组圣水费用与卡牌循环节奏分析皇家塔血量与防守反击窗口',
          wrap: true,
          wrapWidthPx: 210,
        },
      ],
    },
    {
      key: 'liberation-sans',
      candidates: ['/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf'],
      pkg: 'fonts-liberation',
      cssFamily: 'M84VerifyLiberationSans',
      faceIndex: 0,
      samples: [
        { label: 'latin-plain', text: 'Pack my box with five dozen liquor jugs', perChar: true },
        { label: 'latin-kern', text: 'AV To Wa QA Office', perChar: true },
        {
          label: 'wrap-170',
          text: 'Grumpy wizards make toxic brew for the evil Queen and Jack.',
          wrap: true,
          wrapWidthPx: 170,
        },
      ],
    },
  ];
}

function discoverFonts() {
  const found = [];
  for (const candidate of buildFontCandidates()) {
    const existing = candidate.candidates.filter((p) => fs.existsSync(p) && fs.statSync(p).isFile());
    if (existing.length === 0) continue;
    const filePath = existing[0];
    const fontDir = fs.readdirSync(path.dirname(filePath)).filter((f) => /\.(ttf|otf|ttc)$/i.test(f));
    const lic = readPackageLicenseSummary(candidate.pkg, { fontLicenseOverride: candidate.fontLicenseOverride || null });
    found.push({
      key: candidate.key,
      filePath,
      fileName: path.basename(filePath),
      ext: path.extname(filePath).toLowerCase(),
      directorySiblingFontCount: fontDir.length,
      package: candidate.pkg,
      packageVersion: dpkgVersion(candidate.pkg),
      license: lic.licenseId,
      fontLicenseNote: lic.fontLicenseNote,
      licenseIds: lic.licenseIds || [],
      copyrightSummary: lic.copyrightSummary,
      cssFamily: candidate.cssFamily,
      fontFaceAliasFamily: candidate.fontFaceAliasFamily || candidate.cssFamily,
      faceIndex: candidate.faceIndex,
      samples: candidate.samples,
    });
  }
  return found;
}

function loadPlaywright() {
  const errors = [];
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    try {
      const mod = requirePlaywright(candidate);
      if (mod && mod.chromium) return { chromium: mod.chromium, resolvedFrom: candidate };
    } catch (err) {
      errors.push(`${candidate}: ${err.message || String(err)}`);
    }
  }
  return { chromium: null, errors };
}

import { createRequire } from 'node:module';
const requirePlaywright = createRequire(import.meta.url);

async function main() {
  const startedAt = new Date().toISOString();
  const result = {
    mission: 'M84',
    startedAt,
    finishedAt: null,
    environment: {
      platform: process.platform,
      arch: process.arch,
      osType: os.type(),
      osRelease: os.release(),
      distro: null,
      nodeVersion: process.version,
      execPath: process.execPath,
      cpuCount: os.cpus().length,
      totalMemoryBytes: os.totalmem(),
    },
    cargo: null,
    npmTest: null,
    nodeSelfContained: null,
    fontsDiscovered: [],
    browser: null,
    staticServer: null,
  };

  try {
    const osReleaseText = fs.readFileSync('/etc/os-release', 'utf8');
    const pretty = osReleaseText.match(/^PRETTY_NAME=(.*)$/m);
    if (pretty) result.environment.distro = pretty[1].replace(/^"|"$/g, '');
  } catch { /* ignore */ }

  const cargoCheck = runCmd('cargo', ['--version'], { timeoutMs: 10000 });
  const hasCargo = cargoCheck.exitCode === 0 && !cargoCheck.error;
  result.cargo = {
    installed: hasCargo,
    version: hasCargo ? cargoCheck.stdout.trim() : null,
    note: hasCargo
      ? '远端已安装 cargo；本任务聚焦已提交 dist/*.wasm 的运行时自包含验证（不在远端重编 crate）'
      : '服务器未装 Rust，仅测已提交的 dist/*.wasm',
  };

  const npmEnv = { ...process.env };
  delete npmEnv.AUDIT_TYPORA_ROOT;
  delete npmEnv.AUDIT_GAMES_ROOT;
  npmEnv.PLAYWRIGHT_BROWSERS_PATH = PLAYWRIGHT_BROWSERS_PATH;
  const npmBin = fs.existsSync('/usr/local/bin/npm') ? '/usr/local/bin/npm' : 'npm';
  const npmRun = runCmd(npmBin, ['test'], {
    cwd: AUDIT_ROOT,
    env: npmEnv,
    timeoutMs: 360000,
  });
  const npmCombined = `${npmRun.stdout}\n${npmRun.stderr}`;
  result.npmTest = {
    command: 'npm test',
    envOverridesCleared: ['AUDIT_TYPORA_ROOT', 'AUDIT_GAMES_ROOT'],
    exitCode: npmRun.exitCode,
    signal: npmRun.signal,
    error: npmRun.error,
    durationMs: npmRun.durationMs,
    summary: parseNodeTestSummary(npmCombined),
    tailExcerpt: npmCombined.slice(-6000),
  };

  const kernelSessionMod = await import(pathToFileURL(path.join(AUDIT_ROOT, 'kernel', 'session.mjs')).href);
  const fontShaperMod = await import(pathToFileURL(path.join(AUDIT_ROOT, 'src', 'font-shaper-rs', 'index.mjs')).href);

  const layoutWasmPath = path.join(AUDIT_ROOT, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
  const fontWasmPath = path.join(AUDIT_ROOT, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');
  const layoutWasmBytes = new Uint8Array(fs.readFileSync(layoutWasmPath));
  const fontWasmBytes = new Uint8Array(fs.readFileSync(fontWasmPath));

  const { runKernelCoreVerification, runFontNodeCheck } = await import(pathToFileURL(path.join(RUNNER_DIR, 'scenarios.mjs')).href);
  const nodeKernel = await runKernelCoreVerification(layoutWasmBytes, kernelSessionMod.createAuditKernelSession, { deltaRounds: 100 });
  const nodeFontModule = await runFontNodeCheck(fontWasmBytes, fontShaperMod.loadFontShaper);

  result.fontsDiscovered = discoverFonts();
  const nodeFontReal = [];
  for (const font of result.fontsDiscovered) {
    try {
      const shaper = await fontShaperMod.loadFontShaper(fontWasmBytes);
      const meta = shaper.openFont(fs.readFileSync(font.filePath), { faceIndex: font.faceIndex, fontSizePx: 16 });
      const firstSample = font.samples[0].text;
      const bundle = shaper.buildTextBundleAdvances(firstSample);
      nodeFontReal.push({
        key: font.key,
        ok: true,
        unitsPerEm: meta.unitsPerEm,
        ascenderPx: meta.ascenderPx,
        descenderPx: meta.descenderPx,
        sampleText: firstSample,
        advanceSum: bundle.advances.reduce((a, b) => a + b, 0),
      });
    } catch (err) {
      nodeFontReal.push({ key: font.key, ok: false, error: err.message || String(err), code: err.code });
    }
  }
  result.nodeSelfContained = {
    layoutKernel: nodeKernel,
    fontShaperModule: nodeFontModule,
    fontShaperRealFonts: nodeFontReal,
    fontWasmByteLength: fontWasmBytes.byteLength,
    layoutWasmByteLength: layoutWasmBytes.byteLength,
  };

  const server = createStaticServer({
    rootDir: AUDIT_ROOT,
    fontFiles: result.fontsDiscovered,
  });
  const listenInfo = await server.listen(0, '127.0.0.1');
  result.staticServer = {
    host: listenInfo.host,
    port: listenInfo.port,
  };

  const pw = loadPlaywright();
  let browser = null;
  const pageErrors = [];
  const consoleErrors = [];
  try {
    if (!pw.chromium) throw new Error(`Playwright not found: ${(pw.errors || []).join('; ')}`);
    if (!fs.existsSync(CHROMIUM_EXECUTABLE)) throw new Error(`Chromium executable not found at configured path`);

    browser = await pw.chromium.launch({
      executablePath: CHROMIUM_EXECUTABLE,
      args: ['--no-sandbox'],
    });

    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.on('pageerror', (err) => {
      pageErrors.push(String(err && err.stack || err));
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(String(msg.text()));
      }
    });

    const pageUrl = `http://${listenInfo.host}:${listenInfo.port}/tools/remote-verify/browser-fixture.html`;
    await page.goto(pageUrl, { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction(() => typeof window.__runM84BrowserVerify === 'function', null, { timeout: 30000 });
    const browserResult = await page.evaluate(async () => {
      return window.__runM84BrowserVerify();
    });

    const crossEnv = {};
    if (browserResult && browserResult.kernel) {
      for (const [name, s] of Object.entries(browserResult.kernel.scenarios || {})) {
        const nodeS = nodeKernel.scenarios && nodeKernel.scenarios[name];
        crossEnv[name] = nodeS ? compareBoxSnapshots(s.snapshot, nodeS.snapshot) : { equal: false, reason: 'missing-in-node' };
      }
      const nodeDeltaSnap = nodeKernel.delta100 && nodeKernel.delta100.deltaSnapshot;
      crossEnv.delta100After100Deltas = nodeDeltaSnap
        ? compareBoxSnapshots(browserResult.kernel.delta100.deltaSnapshot, nodeDeltaSnap)
        : { equal: false, reason: 'missing-node-delta-snapshot' };
      browserResult.crossEnvironment = crossEnv;
      const allCrossEqual = Object.values(crossEnv).every((c) => c && c.bitExact === true && c.maxAbsError === 0);
      browserResult.crossEnvironmentAllBitExact = allCrossEqual;
      browserResult.ok = browserResult.ok && allCrossEqual;
    }

    result.browser = {
      ok: Boolean(browserResult && browserResult.ok),
      playwrightResolvedFrom: pw.resolvedFrom,
      chromiumVersion: browser.version(),
      executableLabel: 'chromium-1187/chrome-linux/chrome',
      launchArgs: ['--no-sandbox'],
      browsersPathLabel: '/opt/audit-runner-tools/ms-playwright',
      pageUrlLabel: 'http://127.0.0.1:<random-port>/tools/remote-verify/browser-fixture.html',
      pageErrors,
      consoleErrors,
      pageErrorCount: pageErrors.length,
      consoleErrorCount: consoleErrors.length,
      result: browserResult,
    };
  } catch (err) {
    result.browser = {
      ok: false,
      error: err && err.stack ? err.stack : String(err),
      pageErrors,
      consoleErrors,
      pageErrorCount: pageErrors.length,
      consoleErrorCount: consoleErrors.length,
    };
  } finally {
    if (browser) {
      try { await browser.close(); } catch { /* ignore */ }
    }
    await server.close();
    result.staticServer.stats = { ...server.stats };
    result.staticServer.label = '127.0.0.1:<random-port> (ephemeral, closed after verification)';
  }

  result.finishedAt = new Date().toISOString();
  process.stdout.write(`\n__M84_REMOTE_RESULT_JSON__\n${JSON.stringify(result)}\n__M84_REMOTE_RESULT_END__\n`);
}

main().catch((err) => {
  process.stderr.write(`FATAL remote-runner error: ${err && err.stack ? err.stack : String(err)}\n`);
  process.exit(1);
});
