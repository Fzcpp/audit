// M360: wx-air-host ES2018-safe host-global access.
// Verifies the no-es2019-builtins scan of src/platform/wx/wx-air-host.mjs is
// clean (no globalThis / ES2019+ builtins) and that the host still resolves
// wx / performance / requestAnimationFrame through options injection, bare
// global wx, GameGlobal (WeChat JSVM), window (browser) and global (Node).
// Evidence layer: L1-static-host-shim (pure Node mocks; not run on L3/L4).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  WX_AIR_HOST_ERROR_CODES,
  WxAirHostError,
  createWxAirHost,
} from '../../src/platform/wx/wx-air-host.mjs';
import {
  RULE_INFO,
  checkWxSources,
  scanCodeMask,
  scanSourceText,
} from '../../tools/wx-ir-audit/check-wx-sources.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const HOST_REL = 'src/platform/wx/wx-air-host.mjs';
const HOST_PATH = path.join(AUDIT_ROOT, HOST_REL);
const HOST_SOURCE = fs.readFileSync(HOST_PATH, 'utf8');
const RULE = 'no-es2019-builtins';

function withGlobals(entries, fn) {
  const saved = [];
  for (const [name, value] of entries) {
    const hadOwn = Object.prototype.hasOwnProperty.call(globalThis, name);
    saved.push([name, hadOwn, hadOwn ? Object.getOwnPropertyDescriptor(globalThis, name) : null]);
    Object.defineProperty(globalThis, name, {
      value,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
  try {
    return fn();
  } finally {
    for (let i = saved.length - 1; i >= 0; i -= 1) {
      const [name, hadOwn, descriptor] = saved[i];
      if (hadOwn && descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

test('wx-air-host.mjs is clean under the wx source scan (zero no-es2019-builtins violations)', () => {
  const report = checkWxSources({ inputs: [HOST_PATH], cwd: AUDIT_ROOT });
  assert.equal(report.filesScanned, 1);
  assert.equal(report.filesAstParsed, 1, 'wx-air-host.mjs must parse as a full AST');
  assert.equal(report.parseFallbackCount, 0);
  assert.equal(report.errorCount, 0, JSON.stringify(report.violations, null, 2));
  assert.equal(report.warnCount, 0, JSON.stringify(report.violations, null, 2));
  assert.deepEqual(report.violations, []);
  assert.equal(report.pass, true);
  assert.equal(report.summaryByRule[RULE], 0);
  for (const rule of RULE_INFO) {
    assert.equal(report.summaryByRule[rule.rule], 0, `${rule.rule} must stay clean on wx-air-host.mjs`);
  }
  assert.deepEqual(scanSourceText(HOST_SOURCE, HOST_REL), []);
  assert.equal(HOST_SOURCE.includes('globalThis'), false, 'wx-air-host.mjs must not reference globalThis at all');
  assert.equal(scanCodeMask(HOST_SOURCE).includes('globalThis'), false, 'code tokens must not reference globalThis');
  assert.equal(HOST_SOURCE.includes('\r'), false, 'wx-air-host.mjs must use LF line endings');

  // Positive control: the scanner still flags globalThis if it is reintroduced.
  const probe = scanSourceText('const g = globalThis;', 'probe.mjs');
  assert.ok(probe.some((v) => v.rule === RULE && v.severity === 'error'));
});

test('default wx resolution keeps options.wx injection and supports bare global wx, GameGlobal.wx, and window.wx', () => {
  const injectedWx = { getWindowInfo: () => ({ windowWidth: 11, windowHeight: 22, pixelRatio: 2 }) };
  const globalWx = { getWindowInfo: () => ({ windowWidth: 33, windowHeight: 44, pixelRatio: 1 }) };
  const gameGlobalWx = { getWindowInfo: () => ({ windowWidth: 55, windowHeight: 66, pixelRatio: 3 }) };
  const windowWx = { getWindowInfo: () => ({ windowWidth: 77, windowHeight: 88, pixelRatio: 4 }) };

  // No wx source anywhere: fail-fast TypeError is unchanged.
  assert.throws(() => createWxAirHost(), TypeError);

  assert.deepEqual(createWxAirHost({ wx: injectedWx }).getViewport(), { width: 11, height: 22, dpr: 2 });

  withGlobals([['wx', globalWx]], () => {
    assert.deepEqual(createWxAirHost().getViewport(), { width: 33, height: 44, dpr: 1 });
  });

  // WeChat ES2018 host shape: only GameGlobal exists (no bare wx / window).
  withGlobals([['GameGlobal', { wx: gameGlobalWx }]], () => {
    assert.deepEqual(createWxAirHost().getViewport(), { width: 55, height: 66, dpr: 3 });
    // options.wx injection still wins over GameGlobal.
    assert.deepEqual(createWxAirHost({ wx: injectedWx }).getViewport(), { width: 11, height: 22, dpr: 2 });
  });

  // Browser host shape: window.wx.
  withGlobals([['window', { wx: windowWx }]], () => {
    assert.deepEqual(createWxAirHost().getViewport(), { width: 77, height: 88, dpr: 4 });
  });

  // GameGlobal takes precedence over window when both exist.
  withGlobals([['window', { wx: windowWx }], ['GameGlobal', { wx: gameGlobalWx }]], () => {
    assert.deepEqual(createWxAirHost().getViewport(), { width: 55, height: 66, dpr: 3 });
  });
});

test('now falls back to the host global performance clock and still honors options.now', () => {
  const perfValues = [100.5, 101.5];
  let perfIndex = 0;
  withGlobals([['GameGlobal', {
    performance: { now: () => perfValues[perfIndex++] },
  }]], () => {
    const host = createWxAirHost({ wx: {} });
    assert.equal(host.now(), 100.5);
    assert.equal(host.now(), 101.5);
  });
  assert.equal(perfIndex, 2);

  // Node global performance fallback: finite and monotonic non-decreasing.
  const nodeHost = createWxAirHost({ wx: {} });
  let prev = nodeHost.now();
  assert.ok(typeof prev === 'number' && Number.isFinite(prev));
  for (let i = 0; i < 5; i += 1) {
    const cur = nodeHost.now();
    assert.ok(Number.isFinite(cur) && cur >= prev);
    prev = cur;
  }

  // options.now still overrides the host global performance clock.
  withGlobals([['GameGlobal', { performance: { now: () => 999 } }]], () => {
    const injected = createWxAirHost({ wx: {}, now: () => 5 });
    assert.equal(injected.now(), 5);
  });
});

test('requestFrame falls back to the host global requestAnimationFrame and still prefers canvas/wx rAF', () => {
  const rafCbs = [];
  const cafIds = [];
  withGlobals([['GameGlobal', {
    requestAnimationFrame(cb) { rafCbs.push(cb); return 321; },
    cancelAnimationFrame(id) { cafIds.push(id); },
  }]], () => {
    const host = createWxAirHost({ wx: {} });
    let seen = null;
    const id = host.requestFrame((ts) => { seen = ts; });
    assert.equal(id, 321);
    assert.equal(rafCbs.length, 1);
    rafCbs[0](9.5);
    assert.equal(seen, 9.5);
    host.cancelFrame(321);
    assert.deepEqual(cafIds, [321]);
  });

  // Node global requestAnimationFrame fallback (window/self absent).
  const nodeRaf = [];
  withGlobals([['requestAnimationFrame', (cb) => { nodeRaf.push(cb); return 654; }]], () => {
    const host = createWxAirHost({ wx: {} });
    assert.equal(host.requestFrame(() => {}), 654);
    assert.equal(nodeRaf.length, 1);
  });

  // wx.requestAnimationFrame still takes precedence over the host global rAF.
  let wxRafCalls = 0;
  withGlobals([['requestAnimationFrame', () => { throw new Error('global rAF must not be used'); }]], () => {
    const host = createWxAirHost({
      wx: { requestAnimationFrame: () => { wxRafCalls += 1; return 42; } },
    });
    assert.equal(host.requestFrame(() => {}), 42);
    assert.equal(wxRafCalls, 1);
  });

  // Canvas rAF still takes precedence over wx and host global rAF.
  let canvasRafCalls = 0;
  withGlobals([['requestAnimationFrame', () => { throw new Error('global rAF must not be used'); }]], () => {
    const canvas = { requestAnimationFrame: () => { canvasRafCalls += 1; return 7; } };
    const host = createWxAirHost({ wx: {}, screenCanvas: canvas });
    assert.equal(host.requestFrame(() => {}), 7);
    assert.equal(canvasRafCalls, 1);
  });

  // No rAF anywhere still fails fast with RAF_UNAVAILABLE.
  const hostNoRaf = createWxAirHost({ wx: { createCanvas: () => ({ width: 1, height: 1 }) } });
  assert.throws(
    () => hostNoRaf.requestFrame(() => {}),
    (err) => err instanceof WxAirHostError && err.code === WX_AIR_HOST_ERROR_CODES.RAF_UNAVAILABLE,
  );
});
