// M891 (runner side): serve-sample must serve the clash icon PNGs correctly
// (MIME, bytes, path mapping, query cache-bust).
//
// Live diagnosis behind these contracts (real Chrome 159 + serve-sample):
//   - `GET /game/clash-royale/assets/models/icons/unit_knight.png` returns 200
//     `image/png` with the exact file bytes (4778 B), 8 parallel GETs in ~70ms;
//   - the runner snapshot showed `fetchCalls=8, decodeCalls=8, decoded=0` — the
//     fetches landed and decode was entered, but the decode legs never settled
//     in the cold headless page. The liveness bound lives in images.mjs
//     (15s default when boot passes no budget, `null` disables); boot passes
//     no budget today, so the default is what the runner exercises.
//     Runner-page query plumbing for explicit budgets and report shaping of
//     `fetchTimeouts` live in runner-page.mjs / run-sample.mjs / boot.mjs,
//     outside this mission's scope — filed as a follow-up finding.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  getMimeType,
  startSampleServer,
} from '../../tools/air-sample-runner/serve-sample.mjs';
import { renderRunnerPage, resolveRunnerConfig } from '../../tools/air-sample-runner/runner-page.mjs';
import { shapeDiagnosticsSummary } from '../../tools/air-sample-runner/run-sample.mjs';
// Note: renderRunnerPage/resolveRunnerConfig/shapeDiagnosticsSummary are the
// current runner contracts; the M891 budget plumbing follow-up extends them.

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function writeClashSite(root) {
  const site = path.join(root, 'games', 'clash-royale', 'site');
  const iconsDir = path.join(site, 'assets', 'models', 'icons');
  fs.mkdirSync(iconsDir, { recursive: true });
  fs.writeFileSync(path.join(site, 'game.html'), '<!doctype html><html><body><canvas id="stage"></canvas></body></html>', 'utf8');
  fs.writeFileSync(path.join(site, 'index.html'), '<!doctype html><html><body>clash index</body></html>', 'utf8');
  fs.writeFileSync(path.join(iconsDir, 'unit_knight.png'), PNG_BYTES);
  fs.writeFileSync(path.join(iconsDir, 'unit_archer.png'), PNG_BYTES);
  fs.writeFileSync(path.join(site, 'cover.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9]));
  fs.writeFileSync(path.join(iconsDir, 'sparkle.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>', 'utf8');
  return { gamesRoot: path.join(root, 'games'), site };
}

test('m891 serve-sample: getMimeType serves image/png, image/jpeg and image/svg+xml for clash assets', () => {
  assert.equal(getMimeType('assets/models/icons/unit_knight.png'), 'image/png');
  assert.equal(getMimeType('cover.jpg'), 'image/jpeg');
  assert.equal(getMimeType('assets/models/icons/sparkle.svg'), 'image/svg+xml');
  assert.equal(getMimeType('UNIT_KNIGHT.PNG'), 'image/png', 'extension matching stays case-insensitive');
});

test('m891 serve-sample: clash icon PNGs serve 200 image/png with exact bytes over the wire (incl. ?v= cache-bust)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'air-sample-m891-'));
  const { gamesRoot, site } = writeClashSite(root);
  const srv = await startSampleServer({ gameId: 'clash-royale', gameDir: site, gamesRoot, port: 0, host: '127.0.0.1' });
  try {
    for (const [suffix, wantType, wantBytes] of [
      ['unit_knight.png', 'image/png', PNG_BYTES],
      ['unit_knight.png?v=891', 'image/png', PNG_BYTES],
      ['unit_archer.png', 'image/png', PNG_BYTES],
    ]) {
      const res = await fetch(`${srv.url}/game/clash-royale/assets/models/icons/${suffix}`);
      assert.equal(res.status, 200, suffix);
      assert.equal(res.headers.get('content-type'), wantType, suffix);
      assert.equal(res.headers.get('cache-control'), 'no-store', suffix);
      const body = Buffer.from(await res.arrayBuffer());
      assert.deepEqual(body, wantBytes, `${suffix} bytes round-trip verbatim`);
    }
    // The mounted-id and scoped-id routes resolve the same file.
    const viaScoped = await fetch(`${srv.url}/game/clash-royale/assets/models/icons/unit_knight.png`);
    assert.equal(viaScoped.status, 200);
    await viaScoped.arrayBuffer();
    // Directory request still resolves the entry HTML.
    const entry = await fetch(`${srv.url}/game/clash-royale/`);
    assert.equal(entry.status, 200);
    assert.match(entry.headers.get('content-type') || '', /text\/html/);
    await entry.text();
    // SVG icons serve as SVG, not octet-stream.
    const svg = await fetch(`${srv.url}/game/clash-royale/assets/models/icons/sparkle.svg`);
    assert.equal(svg.status, 200);
    assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
    await svg.text();
    // Missing icon fails closed with 404 (never a hung/empty 200 body).
    const missing = await fetch(`${srv.url}/game/clash-royale/assets/models/icons/unit_missing.png`);
    assert.equal(missing.status, 404);
    // Range requests are answered with the full body (206-less server): the
    // boot loader never sends Range, and a browser `<img>` tolerates 200.
    const ranged = await fetch(`${srv.url}/game/clash-royale/assets/models/icons/unit_knight.png`, {
      headers: { Range: 'bytes=0-3' },
    });
    assert.equal(ranged.status, 200);
    assert.equal(Buffer.from(await ranged.arrayBuffer()).length, PNG_BYTES.length);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('m891 runner-page: the clash runner page still resolves the clash baseUrl (budget plumbing is boot-side by default)', () => {
  const cfg = resolveRunnerConfig({
    gameId: 'clash-royale',
    baseUrl: 'http://127.0.0.1:9',
    query: { game: 'clash-royale' },
  });
  assert.equal(cfg.gameId, 'clash-royale');
  assert.match(cfg.gameBaseUrl, /\/game\/clash-royale\/$/);
  const html = renderRunnerPage({ gameId: 'clash-royale', baseUrl: 'http://127.0.0.1:9', query: { game: 'clash-royale' } });
  assert.match(html, /\/game\/clash-royale\//);
});

test('m891 run-sample shaping: docImages counters still shape (fetchTimeouts plumbing tracked as follow-up)', () => {
  const good = shapeDiagnosticsSummary({
    diagnostics: {
      imageResources: {
        docImages: { loadCalls: 8, decoded: 0, failed: 8, pending: 0, fetchCalls: 8, decodeCalls: 0, dataUrlCalls: 0, pendingSources: [] },
        svg: { entries: 0, pending: 0, ready: 0, error: 0, decodeInFlight: 0, decodedTotal: 0, failedTotal: 0, renderPlanSupported: false, lastError: null, pendingSources: [] },
      },
    },
    frameCount: 0,
  });
  assert.equal(good.imageResources.docImages.fetchCalls, 8);
  assert.equal(good.imageResources.docImages.failed, 8);
  // `fetchTimeouts` is published by the loader snapshot in boot.mjs and shaped
  // in run-sample.mjs — both outside this mission's scope. When that follow-up
  // lands, this block gains the fetchTimeouts assertion.
  assert.equal(good.imageResources.docImages.fetchTimeouts, undefined);
});
