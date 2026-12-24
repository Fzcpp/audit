import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as fontAuthorityExports from '../../src/font-authority/index.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(TEST_DIR, '..', '..', 'src', 'font-authority');

test('src/font-authority public entry exports expected factory, class, fingerprint and route helpers', () => {
  assert.equal(typeof fontAuthorityExports.createFontMetricsAuthority, 'function');
  assert.equal(typeof fontAuthorityExports.FontMetricsAuthority, 'function');
  assert.equal(typeof fontAuthorityExports.resolveShapingRoute, 'function');
  assert.equal(typeof fontAuthorityExports.computeFontFingerprint, 'function');
  assert.equal(typeof fontAuthorityExports.decodeRfa1Snapshot, 'function');
  assert.equal(typeof fontAuthorityExports.decodeFbm1Snapshot, 'function');
  assert.equal(typeof fontAuthorityExports.DEFAULT_METRIC_ALGO_VERSION, 'string');
  assert.equal(fontAuthorityExports.DEFAULT_METRIC_ALGO_VERSION, 'audit-metrics-v1');
});

test('src/font-authority sources are pure LF browser/wx-safe JS: no node:*, tools/, eval, TextEncoder, or non-deterministic clocks/randomness', () => {
  const files = fs.readdirSync(SRC_DIR).filter((name) => name.endsWith('.mjs')).sort();
  assert.ok(files.includes('authority.mjs'));
  assert.ok(files.includes('index.mjs'));
  assert.ok(files.includes('fingerprint.mjs'));
  assert.ok(files.includes('snapshots.mjs'));
  assert.ok(files.includes('routing.mjs'));

  for (const file of files) {
    const rawBytes = fs.readFileSync(path.join(SRC_DIR, file));
    assert.equal(rawBytes.includes(0x0d), false, `${file} must not contain CR bytes (pure LF required)`);
    const source = rawBytes.toString('utf8');

    const forbidden = [
      { label: 'node: import', pattern: /(?:from|import)\s*\(?\s*['"]node:/ },
      { label: 'bare builtin import', pattern: /(?:from|import)\s*\(?\s*['"](?:fs|path|crypto|http|https|os|url|buffer|child_process|worker_threads)['"]/ },
      { label: 'import from tools/', pattern: /(?:from|import)\s*\(?\s*['"][^'"]*\/tools\// },
      { label: 'require(', pattern: /\brequire\s*\(/ },
      { label: 'eval(', pattern: /(?:^|[^\w$])eval\s*\(/ },
      { label: 'new Function', pattern: /new\s+Function\b/ },
      { label: 'TextEncoder', pattern: /\bTextEncoder\b/ },
      { label: 'TextDecoder', pattern: /\bTextDecoder\b/ },
      { label: 'Date.now', pattern: /\bDate\.now\s*\(/ },
      { label: 'performance.now', pattern: /\bperformance\.now\s*\(/ },
      { label: 'Math.random', pattern: /\bMath\.random\s*\(/ },
      { label: 'warm-manifest', pattern: /warm-manifest/ },
    ];
    for (const rule of forbidden) {
      assert.equal(rule.pattern.test(source), false, `${file} must not contain ${rule.label}`);
    }

    const importSpecifiers = Array.from(source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)).map((m) => m[1]);
    for (const spec of importSpecifiers) {
      assert.ok(spec.startsWith('./') || spec.startsWith('../'), `${file} import '${spec}' must be relative`);
      assert.ok(!spec.includes('tools/') && !spec.includes('compiler/'), `${file} must not depend on tools/ or compiler/ (INV-18)`);
    }
  }
});

test('accepts explicit bearing offset within coherence', async () => {
  const { createFontMetricsAuthority } = fontAuthorityExports;
  const { buildHudFixtureFont } = await import('../font-shaper-rs/ttf-builder.mjs');
  const wasmBytes = fs.readFileSync(path.resolve(SRC_DIR, '..', '..', 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm'));
  const authority = createFontMetricsAuthority({ wasmBytes, fontBytes: buildHudFixtureFont(), fontSizePx: 16, fontKeyId: 1 });
  const clean = authority.buildPenInstancePlan('AV0123', { fontKeyId: 1 });
  assert.equal(clean.coherent, true);
  assert.equal(clean.maxAdvanceDeltaPx < 0.01, true);

  const shifted = authority.buildPenInstancePlan('AV0123', { fontKeyId: 1 }, { bearingX: 2.0 });
  assert.equal(shifted.bearingOffsetsExact, true, 'bearing of 2px is exactly accounted for');
  assert.ok(Math.abs(shifted.maxAdvanceDeltaPx) < 0.01, 'pen origin stays coherent even with non-zero quad bearing');
  assert.ok(shifted.maxRawTexDeltaPx > 1.99, 'raw quad x0 reflects the explicit 2px bearing');
});
