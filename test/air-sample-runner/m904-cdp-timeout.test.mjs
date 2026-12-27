// M904: runner CDP evaluate timeout configurable (--cdp-timeout-ms).
// The old hard 10000ms per-CDP-call cap failed closed on heavy real-Chrome
// boots (M894 metro-dash: 'CDP Runtime.evaluate timed out after 10000ms'
// after 1/3 frames under external Chrome load). The timeout now scales by
// default from --timeout-ms (min(timeoutMs, 30000)) and is overridable.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_CDP_TIMEOUT_MS,
  DEFAULT_RUNNER_TIMEOUT_MS,
  MAX_CDP_TIMEOUT_MS,
  MIN_CDP_TIMEOUT_MS,
  buildRunnerUrl,
  buildSampleReport,
  captureSampleInChrome,
  formatSampleHelp,
  parseSampleArgs,
  resolveCdpTimeoutMs,
} from '../../tools/air-sample-runner/run-sample.mjs';
import {
  createFakeChromeChild,
  createFakeCdpFactory,
  makePassingSample,
} from './fixtures.mjs';

test('m904: parseSampleArgs accepts --cdp-timeout-ms and refuses junk', () => {
  const opts = parseSampleArgs(['--cdp-timeout-ms', '45000', '--timeout-ms', '30000']);
  assert.equal(opts.cdpTimeoutMs, 45000);
  assert.equal(opts.timeoutMs, 30000);
  assert.throws(() => parseSampleArgs(['--cdp-timeout-ms', '0']), /--cdp-timeout-ms must be a positive integer/);
  assert.throws(() => parseSampleArgs(['--cdp-timeout-ms', '-5']), /--cdp-timeout-ms must be a positive integer/);
  assert.throws(() => parseSampleArgs(['--cdp-timeout-ms', '1.5']), /--cdp-timeout-ms must be a positive integer/);
  assert.throws(() => parseSampleArgs(['--cdp-timeout-ms', 'abc']), /--cdp-timeout-ms must be a positive integer/);
  assert.throws(() => parseSampleArgs(['--cdp-timeout-ms']), /missing value for --cdp-timeout-ms/);
  assert.ok(formatSampleHelp().includes('--cdp-timeout-ms'));
});

test('m904: resolveCdpTimeoutMs defaults to min(timeoutMs, 30000)', () => {
  assert.equal(resolveCdpTimeoutMs({}), 30000);
  assert.equal(resolveCdpTimeoutMs({ timeoutMs: 30000 }), 30000);
  assert.equal(resolveCdpTimeoutMs({ timeoutMs: 60000 }), 30000);
  assert.equal(resolveCdpTimeoutMs({ timeoutMs: 5000 }), 5000);
  assert.equal(resolveCdpTimeoutMs({ timeoutMs: 'junk' }), DEFAULT_RUNNER_TIMEOUT_MS);
  assert.equal(DEFAULT_CDP_TIMEOUT_MS, 30000);
});

test('m904: resolveCdpTimeoutMs explicit value wins, clamped to sanity bounds', () => {
  assert.equal(resolveCdpTimeoutMs({ cdpTimeoutMs: 45000 }), 45000);
  assert.equal(resolveCdpTimeoutMs({ cdpTimeoutMs: 45000, timeoutMs: 5000 }), 45000);
  // Below the floor: clamp up instead of allowing a hair-trigger timeout.
  assert.equal(resolveCdpTimeoutMs({ cdpTimeoutMs: 100 }), MIN_CDP_TIMEOUT_MS);
  // Above the ceiling: clamp down so a typo cannot hang a run for hours.
  assert.equal(resolveCdpTimeoutMs({ cdpTimeoutMs: 999999999 }), MAX_CDP_TIMEOUT_MS);
  // Junk explicit values fall back to the scaled default (positiveInt semantics).
  assert.equal(resolveCdpTimeoutMs({ cdpTimeoutMs: 0, timeoutMs: 7000 }), 7000);
  assert.equal(resolveCdpTimeoutMs({ cdpTimeoutMs: -1 }), 30000);
  assert.equal(resolveCdpTimeoutMs({ cdpTimeoutMs: 1.5, timeoutMs: 8000 }), 8000);
  assert.equal(resolveCdpTimeoutMs({ cdpTimeoutMs: 'x' }), 30000);
});

test('m904: buildRunnerUrl does not leak cdp-timeout into the page URL', () => {
  // The per-call budget is runner-side (Node CDP client); the in-page boot
  // budget stays --timeout-ms. Spelling it into the URL would be dead config.
  const url = new URL(buildRunnerUrl('http://127.0.0.1:0', {
    gameId: 'metro-dash',
    timeoutMs: 30000,
    cdpTimeoutMs: 45000,
  }));
  assert.equal(url.pathname, '/runner');
  assert.equal(url.searchParams.get('timeout-ms'), '30000');
  assert.equal(url.searchParams.get('cdp-timeout-ms'), null);
});

test('m904: buildSampleReport records the effective cdpTimeoutMs in runnerConfig', () => {
  const captured = {
    gameId: 'metro-dash',
    sample: makePassingSample(),
    probe: null,
    screenshotBytes: null,
    consoleMessages: [],
    pageErrors: [],
  };
  // Default: scaled from the overall budget.
  const dflt = buildSampleReport(captured, {});
  assert.equal(dflt.runnerConfig.cdpTimeoutMs, 30000);
  const scaled = buildSampleReport(captured, { timeoutMs: 5000 });
  assert.equal(scaled.runnerConfig.cdpTimeoutMs, 5000);
  // Explicit wins over the scaled default.
  const explicit = buildSampleReport(captured, { timeoutMs: 5000, cdpTimeoutMs: 45000 });
  assert.equal(explicit.runnerConfig.cdpTimeoutMs, 45000);
});

test('m904: captureSampleInChrome threads the resolved timeout into the CDP client', async () => {
  const child = createFakeChromeChild();
  const cdpFactory = createFakeCdpFactory({});
  const result = await captureSampleInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/runner?game=metro-dash',
    timeoutMs: 30000,
    cdpTimeoutMs: 45000,
  }, {
    spawn: () => child,
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
    cdpFactory,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
  });
  assert.equal(cdpFactory.created[0].factoryOptions.callTimeoutMs, 45000);
  assert.equal(result.cdpTimeoutMs, 45000);
});

test('m904: captureSampleInChrome defaults the CDP timeout from --timeout-ms (not the old 10000 cap)', async () => {
  // Regression for M894: with the default 30000ms boot budget the per-call
  // window must be 30000ms, never the hard 10000ms that failed closed after
  // 1/3 frames under heavy Three compile load.
  for (const [timeoutMs, expected] of [[30000, 30000], [5000, 5000], [90000, 30000]]) {
    const child = createFakeChromeChild();
    const cdpFactory = createFakeCdpFactory({});
    const result = await captureSampleInChrome({
      chromePath: 'C:/fake/chrome.exe',
      url: 'http://127.0.0.1:0/runner?game=metro-dash',
      timeoutMs,
    }, {
      spawn: () => child,
      fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
      cdpFactory,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    });
    assert.equal(cdpFactory.created[0].factoryOptions.callTimeoutMs, expected, `timeoutMs=${timeoutMs}`);
    assert.notEqual(cdpFactory.created[0].factoryOptions.callTimeoutMs, 10000);
    assert.equal(result.cdpTimeoutMs, expected);
  }
});

test('m904: a CDP evaluate timeout keeps its clean error message and partial evidence', async () => {
  const child = createFakeChromeChild();
  const cdpFactory = () => {
    const client = createFakeCdpFactory({ sample: makePassingSample() })('ws://fake', {});
    const originalSend = client.send.bind(client);
    client.send = async (method, params, sessionId) => {
      if (method === 'Runtime.evaluate' && String(params.expression || '').includes('__airSample')) {
        // Mirror createCdpClient's reject message with the configured budget.
        throw new Error('CDP Runtime.evaluate timed out after 45000ms');
      }
      return originalSend(method, params, sessionId);
    };
    return client;
  };
  await assert.rejects(
    () => captureSampleInChrome({
      chromePath: 'C:/fake/chrome.exe',
      url: 'http://127.0.0.1:0/runner?game=metro-dash',
      timeoutMs: 30000,
      cdpTimeoutMs: 45000,
    }, {
      spawn: () => child,
      fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
      cdpFactory,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    }),
    (err) => {
      assert.match(err.message, /^CDP Runtime\.evaluate timed out after 45000ms$/);
      assert.ok(err.partial && typeof err.partial === 'object');
      return true;
    },
  );
});
