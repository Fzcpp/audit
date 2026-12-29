import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync } from 'node:zlib';

import { EXPECTED_EXPORTS } from '../../tools/air-core-gate/core-gate.mjs';
import { parseArgs } from '../../tools/air-core-gate/check-core.mjs';
import { buildWasm, signedConstReturnBody } from './fixtures.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CLI_PATH = path.join(AUDIT_DIR, 'tools', 'air-core-gate', 'check-core.mjs');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
}

function passingWasm() {
  const funcs = EXPECTED_EXPORTS.filter((e) => e.kind === 'function');
  return buildWasm({
    exports: EXPECTED_EXPORTS.map((e) => ({ name: e.name, kind: e.kind })),
    globals: 2,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: funcs.map((e) => {
      if (e.name === 'air_core_abi_version') return signedConstReturnBody(1);
      if (e.name === 'air_core_capabilities') return signedConstReturnBody(0x7e);
      return [0x0b];
    }),
  });
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: AUDIT_DIR,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60000,
  });
}

test('M111 CLI happy path: exit 0, JSON report matches stdout summary, probe values reported', () => {
  withTempDir('m111-cli-ok-', (dir) => {
    const wasmPath = path.join(dir, 'core.wasm');
    const wasm = passingWasm();
    fs.writeFileSync(wasmPath, wasm);
    fs.writeFileSync(`${wasmPath}.br`, brotliCompressSync(wasm));
    const jsonOut = path.join(dir, 'report.json');
    const r = runCli([wasmPath, '--br-required', '--probe-abi', '--json-out', jsonOut]);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /\[air-core-gate\] schema=air-core-gate-report\/1/);
    assert.match(r.stdout, /pass=true/);
    assert.match(r.stdout, /abiProbe status=ok abiVersion=1 capabilities=126/);

    const report = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    assert.equal(report.pass, true);
    assert.equal(report.input.bytes, wasm.length);
    assert.equal(report.brTwin.status, 'ok');
    assert.deepEqual(report.abiProbe, { status: 'ok', abiVersion: 1, capabilities: 0x7e, error: null });
    // No absolute paths / timestamps leak into the deterministic report.
    const raw = fs.readFileSync(jsonOut, 'utf8');
    assert.equal(raw.includes(dir), false);
    assert.equal(raw.includes('D:\\') || raw.includes('D:/'), false);
  });
});

test('M111 CLI gate failure exits 1 with a full report (missing exports on a dist subset)', () => {
  withTempDir('m111-cli-fail-', (dir) => {
    const src = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
    const copy = path.join(dir, 'layout.wasm');
    fs.copyFileSync(src, copy);
    const jsonOut = path.join(dir, 'report.json');
    const r = runCli([copy, '--json-out', jsonOut]);
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /pass=false/);
    assert.match(r.stdout, /FAIL exports-missing/);
    const report = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    assert.equal(report.pass, false);
    assert.equal(report.exports.namespaces.layout.present, 34);
    assert.equal(report.exports.namespaces.core.present, 0);
    assert.equal(report.input.label, 'layout.wasm');
  });
});

test('M111 CLI structural errors exit 2 and write no report', () => {
  withTempDir('m111-cli-struct-', (dir) => {
    const jsonOut = path.join(dir, 'report.json');
    const cases = [
      [], // missing positional
      ['--bogus-flag'],
      [path.join(dir, 'missing.wasm')],
      [path.join(dir, 'notwasm.txt')],
    ];
    fs.writeFileSync(path.join(dir, 'notwasm.txt'), 'hello');
    for (const args of cases) {
      const r = runCli([...args, '--json-out', jsonOut]);
      assert.equal(r.status, 2, `args=${args.join(' ')} stdout=${r.stdout} stderr=${r.stderr}`);
      assert.equal(fs.existsSync(jsonOut), false, `no report may be written for args=${args.join(' ')}`);
    }
    // Two positionals.
    const wasmPath = path.join(dir, 'a.wasm');
    fs.writeFileSync(wasmPath, passingWasm());
    const r = runCli([wasmPath, wasmPath]);
    assert.equal(r.status, 2, r.stderr);
    // --json-out overwriting the input is refused (exit 2, input untouched).
    const before = fs.readFileSync(wasmPath);
    const r2 = runCli([wasmPath, '--json-out', wasmPath]);
    assert.equal(r2.status, 2, r2.stderr);
    assert.deepEqual(fs.readFileSync(wasmPath), before);
  });
});

test('M111 CLI refuses reports/ output without --allow-reports-write; json-out == twin path refused', () => {
  withTempDir('m111-cli-reports-', (dir) => {
    const wasmPath = path.join(dir, 'core.wasm');
    fs.writeFileSync(wasmPath, passingWasm());
    const reportsJson = path.join(AUDIT_DIR, 'reports', 'm111-should-not-exist.json');
    try {
      const r = runCli([wasmPath, '--json-out', reportsJson]);
      assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
      assert.equal(fs.existsSync(reportsJson), false);
    } finally {
      try { fs.rmSync(reportsJson, { force: true }); } catch { /* ignore */ }
    }
    const rTwin = runCli([wasmPath, '--json-out', `${wasmPath}.br`]);
    assert.equal(rTwin.status, 2, rTwin.stderr);
    assert.match(rTwin.stderr, /覆盖/);
  });
});

test('M111-r1 CLI refuses REPORTS/ uppercase variant on win32 (case-insensitive reports guard)', () => {
  if (process.platform !== 'win32') return; // NTFS path casing is the vector under test
  withTempDir('m111-cli-reports-case-', (dir) => {
    const wasmPath = path.join(dir, 'core.wasm');
    fs.writeFileSync(wasmPath, passingWasm());
    const reportsJson = path.join(AUDIT_DIR, 'REPORTS', 'm111-should-not-exist-case.json');
    try {
      const r = runCli([wasmPath, '--json-out', reportsJson]);
      assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
      assert.equal(fs.existsSync(reportsJson), false);
      // Mixed-case spelling of the audit dir itself must be refused too.
      const mixedJson = path.join(AUDIT_DIR, 'reports', 'm111-should-not-exist-mixed.json');
      const upperAuditDir = AUDIT_DIR.toUpperCase();
      const mixedPath = path.join(upperAuditDir, 'REPORTS', 'm111-should-not-exist-mixed.json');
      try {
        const rMixed = runCli([wasmPath, '--json-out', mixedPath]);
        assert.equal(rMixed.status, 2, `${rMixed.stdout}\n${rMixed.stderr}`);
        assert.equal(fs.existsSync(mixedJson), false);
      } finally {
        try { fs.rmSync(mixedJson, { force: true }); } catch { /* ignore */ }
      }
    } finally {
      try { fs.rmSync(reportsJson, { force: true }); } catch { /* ignore */ }
    }
  });
});

test('M111 CLI --expect-file overrides the pinned list; malformed expect file exits 2', () => {
  withTempDir('m111-cli-expect-', (dir) => {
    const wasmPath = path.join(dir, 'small.wasm');
    fs.writeFileSync(wasmPath, buildWasm({
      exports: [
        { name: 'memory', kind: 'memory' },
        { name: 'only_func', kind: 'function' },
      ],
      functionBodies: [[0x0b]],
    }));
    const expectPath = path.join(dir, 'expect.json');
    fs.writeFileSync(expectPath, JSON.stringify(['memory:memory', 'only_func:function']));
    const ok = runCli([wasmPath, '--expect-file', expectPath]);
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);

    // Same wasm against the default 112 pin must fail the gate (exit 1).
    const gated = runCli([wasmPath]);
    assert.equal(gated.status, 1, `${gated.stdout}\n${gated.stderr}`);

    fs.writeFileSync(expectPath, '{"exports": "nope"}');
    const bad = runCli([wasmPath, '--expect-file', expectPath]);
    assert.equal(bad.status, 2, `${bad.stdout}\n${bad.stderr}`);
    fs.writeFileSync(expectPath, 'not json{');
    const bad2 = runCli([wasmPath, '--expect-file', expectPath]);
    assert.equal(bad2.status, 2, `${bad2.stdout}\n${bad2.stderr}`);
  });
});

test('M111 CLI twin modes: --br-required without twin exits 1; --br-off ignores a corrupt twin', () => {
  withTempDir('m111-cli-twin-', (dir) => {
    const wasmPath = path.join(dir, 'core.wasm');
    fs.writeFileSync(wasmPath, passingWasm());
    const required = runCli([wasmPath, '--br-required']);
    assert.equal(required.status, 1, `${required.stdout}\n${required.stderr}`);
    assert.match(required.stdout, /FAIL br-twin-missing/);

    fs.writeFileSync(`${wasmPath}.br`, Buffer.from([0xde, 0xad, 0xbe, 0xef]));
    const auto = runCli([wasmPath]);
    assert.equal(auto.status, 1, `${auto.stdout}\n${auto.stderr}`);
    const off = runCli([wasmPath, '--br-off']);
    assert.equal(off.status, 0, `${off.stdout}\n${off.stderr}`);
    assert.match(off.stdout, /brTwin mode=off status=disabled/);
  });
});

test('M111 parseArgs: br-mode spellings, mutual exclusion, duplicate and missing values fail closed', () => {
  assert.equal(parseArgs(['x.wasm']).brMode, 'auto');
  assert.equal(parseArgs(['x.wasm', '--br-required']).brMode, 'required');
  assert.equal(parseArgs(['x.wasm', '--br-mode=off']).brMode, 'off');
  assert.equal(parseArgs(['--probe-abi', 'x.wasm']).probeAbi, true);
  assert.throws(() => parseArgs(['x.wasm', '--br-required', '--br-off']), /互斥/);
  assert.throws(() => parseArgs(['x.wasm', '--br-mode', 'required', '--br-auto']), /互斥/);
  assert.throws(() => parseArgs(['x.wasm', '--json-out']), /缺少有效取值/);
  assert.throws(() => parseArgs(['x.wasm', '--json-out', 'a', '--json-out', 'b']), /重复/);
  assert.throws(() => parseArgs(['x.wasm', '--unknown']), /未知/);
  assert.throws(() => parseArgs(['x.wasm', 'y.wasm']), /位置参数/);
  assert.throws(() => parseArgs(['x.wasm', '--probe-abi=true']), /不接受取值/);
});
