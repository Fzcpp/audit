// Executed on Tencent Cloud INSIDE `audit-with-browser-lock`.
// Launches Chromium 140 with args: ['--no-sandbox'] and runs:
//   - chrome-native arm (2 full passes for determinism selfCheck)
//   - bridge-over-dom-adapter arm (2 passes for determinism check)
//   - 3 negative-control fault injections on the native Chrome trace
// Writes raw run JSON to the output path passed as argv[2], then closes browser.

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire('/opt/audit-runner-tools/node_modules/');
const { chromium } = require('playwright');

function resolvePlaywrightMeta() {
  try {
    return require('playwright/package.json').version;
  } catch {
    return 'unknown';
  }
}

async function main() {
  const inputPath = process.argv[2];
  const outPath = process.argv[3];
  const payload = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const { bundleSource, plans, chromePath } = payload;

  const executablePath = chromePath || '/opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome';
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox'],
  });

  const startedAt = new Date().toISOString();
  try {
    const context = await browser.newContext({
      viewport: { width: 800, height: 700 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    await page.goto('about:blank');
    await page.addScriptTag({ content: bundleSource });

    const runBatch = async (armMode, planSubset, faultKind) => {
      // Batch in chunks of 30 to keep CDP messages small and isolated
      const out = [];
      const chunkSize = 30;
      for (let i = 0; i < planSubset.length; i += chunkSize) {
        const chunk = planSubset.slice(i, i + chunkSize);
        const res = await page.evaluate(async ({ arm, plansSlice, fault }) => {
          const mod = globalThis.__DomP0Modules.__load('tools/dom-p0-verify/browser-entry.mjs');
          return mod.runPlanBatchInBrowser({ armMode: arm, plans: plansSlice, injectedFault: fault });
        }, { arm: armMode, plansSlice: chunk, fault: faultKind || null });
        out.push(...res);
      }
      return out;
    };

    const chromePass1 = await runBatch('chrome-native', plans, null);
    const chromePass2 = await runBatch('chrome-native', plans, null);
    const domAdapterPass1 = await runBatch('bridge-over-dom-adapter', plans, null);
    const domAdapterPass2 = await runBatch('bridge-over-dom-adapter', plans, null);

    // Negative controls: 3 explicit (caseId, faultKind) pairs, each verified to mismatch its clean Chrome trace
    const negSpecs = payload.negativeControlSpecs || [
      { caseId: 'ev-001', faultKind: 'swap-event-order' },
      { caseId: 'ev-005', faultKind: 'drop-once-second-suppression' },
      { caseId: 'ds-003', faultKind: 'corrupt-dataset-delete' },
    ];
    const negFaulted = [];
    for (const spec of negSpecs) {
      const p = plans.find((it) => it.id === spec.caseId);
      if (!p) continue;
      const clean = await runBatch('chrome-native', [p], null);
      const faulted = await runBatch('chrome-native', [p], spec.faultKind);
      negFaulted.push({ caseId: p.id, faultKind: spec.faultKind, cleanTrace: clean[0], faultedTrace: faulted[0] });
    }

    const envInfo = await page.evaluate(() => {
      const ua = navigator.userAgent;
      return { userAgent: ua, platform: navigator.platform, hardwareConcurrency: navigator.hardwareConcurrency, devicePixelRatio: window.devicePixelRatio };
    });

    fs.writeFileSync(outPath, JSON.stringify({
      startedAt,
      finishedAt: new Date().toISOString(),
      environment: {
        host: 'tencent-cloud audit-tencent (Linux x86_64)',
        browserLock: 'audit-with-browser-lock (AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900)',
        chromiumLaunchArgs: ['--no-sandbox'],
        executablePath,
        playwrightVersion: resolvePlaywrightMeta(),
        ...envInfo,
      },
      chromePass1,
      chromePass2,
      domAdapterPass1,
      domAdapterPass2,
      negFaulted,
    }), 'utf8');
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
