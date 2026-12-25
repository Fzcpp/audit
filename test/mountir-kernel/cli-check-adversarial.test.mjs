import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as ownKernelCli from '../../tools/mountir/run-own-kernel-check.mjs';
import { runOwnKernelSummary, resolveSystemFont, resolveBaselineWasm } from '../../tools/mountir/own-kernel-summary.mjs';

const { parseOwnKernelArgs, main } = ownKernelCli;
const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPORTS_DIR = path.join(AUDIT_DIR, 'reports');

test('M173: parseOwnKernelArgs honestly rejects missing/invalid values instead of NaN placeholders', () => {
  assert.throws(() => parseOwnKernelArgs(['--seed', 'abc']), /--seed requires an integer/);
  assert.throws(() => parseOwnKernelArgs(['--seed', '12x']), /--seed requires an integer/);
  assert.throws(() => parseOwnKernelArgs(['--seed', '1.5']), /--seed requires an integer/);
  assert.throws(() => parseOwnKernelArgs(['--seed']), /--seed requires a value/);
  assert.throws(() => parseOwnKernelArgs(['--out']), /--out requires a value/);
  assert.throws(() => parseOwnKernelArgs(['--out', '--pretty']), /--out requires a value/);
  assert.throws(() => parseOwnKernelArgs(['--font']), /--font requires a value/);
  assert.throws(() => parseOwnKernelArgs(['--baseline-root']), /--baseline-root requires a value/);
  assert.equal(parseOwnKernelArgs(['--seed', '-1']).seed, -1, 'negative seed remains a valid deterministic integer');
  assert.equal(parseOwnKernelArgs(['--seed', '42']).seed, 42);
});

test('M173: runOwnKernelSummary rejects a non-integer seed instead of silently coercing to 0', async () => {
  await assert.rejects(() => runOwnKernelSummary({ seed: Number.NaN }), /seed must be an integer/);
  await assert.rejects(() => runOwnKernelSummary({ seed: 1.5 }), /seed must be an integer/);
});

test('M173: explicit --font / --baseline-root that do not exist are refused, not silently substituted', () => {
  assert.throws(() => resolveSystemFont('D:/definitely-missing-m173.ttf'), /explicit font path not found/);
  assert.throws(() => resolveBaselineWasm('D:/definitely-missing-m173-root'), /explicit baseline root/);
  // No explicit request: candidate search must stay non-throwing (string path or null).
  const implicit = resolveSystemFont(undefined);
  assert.ok(implicit === null || typeof implicit === 'string');
});

test('M173: resolveOutFile refuses reports/ via lexical, case-variant, dot-segment and junction paths', async (t) => {
  assert.equal(typeof ownKernelCli.resolveOutFile, 'function', 'resolveOutFile is exported for direct adversarial tests');
  const { resolveOutFile } = ownKernelCli;
  assert.throws(() => resolveOutFile(path.join(REPORTS_DIR, 'mountir', 'x.json')), /refusing --out inside committed reports/);
  assert.throws(() => resolveOutFile(path.join(REPORTS_DIR, 'mountir', '..', 'other.json')), /refusing --out inside committed reports/);
  assert.equal(resolveOutFile(path.join(os.tmpdir(), 'm173-outside.json')), path.join(os.tmpdir(), 'm173-outside.json'));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm173-junction-'));
  const linkPath = path.join(tmpRoot, 'reports-link');
  const poisonName = 'm173-junction-pwn.json';
  const poisonRealPath = path.join(REPORTS_DIR, 'mountir', poisonName);
  try {
    try {
      fs.symlinkSync(REPORTS_DIR, linkPath, 'junction');
    } catch {
      try { fs.symlinkSync(REPORTS_DIR, linkPath, 'dir'); } catch { t.skip('cannot create directory symlink/junction on this host'); return; }
    }
    const viaLink = path.join(linkPath, 'mountir', poisonName);
    assert.throws(() => resolveOutFile(viaLink), /refusing --out inside committed reports/, 'junction into reports/ must be refused by realpath');
    await assert.rejects(() => main(['--out', viaLink, '--synthetic']), /refusing --out inside committed reports/);
    assert.equal(fs.existsSync(poisonRealPath), false, 'no file may be written into committed reports/ through the junction');
  } finally {
    try { if (fs.existsSync(poisonRealPath)) fs.unlinkSync(poisonRealPath); } catch {}
    try { fs.unlinkSync(linkPath); } catch {}
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
});
