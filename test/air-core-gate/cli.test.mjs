// check-core gates ABI 5 only. Every ABI 1-4 reference in this file is a
// rejection-only fail-closed pin: --abi 1-4 exit 2, and abiVersion 3/4 headers
// exit 1 as abi-probe:abi-mismatch. No positive legacy-profile test remains.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync } from 'node:zlib';

import {
  EXPECTED_EXPORTS,
  KNOWN_CAPABILITIES_V5,
} from '../../tools/air-core-gate/core-gate.mjs';
import { parseArgs } from '../../tools/air-core-gate/check-core.mjs';
import { buildWasm, signedConstReturnBody } from './fixtures.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CLI_PATH = path.join(AUDIT_DIR, 'tools', 'air-core-gate', 'check-core.mjs');
const DIST_V5_WASM = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist', 'audit_core.wasm');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
}

function passingWasm({ abiVersion = 5, capabilities = KNOWN_CAPABILITIES_V5 } = {}) {
  const funcs = EXPECTED_EXPORTS.filter((e) => e.kind === 'function');
  return buildWasm({
    exports: EXPECTED_EXPORTS.map((e) => ({ name: e.name, kind: e.kind })),
    globals: 0,
    valueReturningExports: ['air_core_abi_version', 'air_core_capabilities'],
    functionBodies: funcs.map((e) => {
      if (e.name === 'air_core_abi_version') return signedConstReturnBody(abiVersion);
      if (e.name === 'air_core_capabilities') return signedConstReturnBody(capabilities);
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

test('CLI happy path on committed dist with --abi 5: exit 0, probe values reported, no reports/ writes', () => {
  const distBefore = fs.readdirSync(path.dirname(DIST_V5_WASM)).sort();
  const r = runCli([DIST_V5_WASM, '--abi', '5', '--probe-abi', '--br-auto']);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /\[air-core-gate\] schema=air-core-gate-report\/1/);
  assert.match(r.stdout, /pass=true/);
  assert.match(r.stdout, /abiProbe status=ok abiVersion=5 capabilities=2147483646/);
  assert.deepEqual(fs.readdirSync(path.dirname(DIST_V5_WASM)).sort(), distBefore);
});

test('CLI happy path on synthetic ABI 5 copy in temp dir: exit 0, JSON report matches stdout summary', () => {
  const createdDir = withTempDir('m572-cli-ok-', (dir) => {
    const wasmPath = path.join(dir, 'core.wasm');
    const wasm = passingWasm();
    fs.writeFileSync(wasmPath, wasm);
    fs.writeFileSync(`${wasmPath}.br`, brotliCompressSync(wasm));
    const jsonOut = path.join(dir, 'report.json');
    const r = runCli([wasmPath, '--abi', '5', '--br-required', '--probe-abi', '--json-out', jsonOut]);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /\[air-core-gate\] schema=air-core-gate-report\/1/);
    assert.match(r.stdout, /pass=true/);
    assert.match(r.stdout, /abiProbe status=ok abiVersion=5 capabilities=2147483646/);

    const raw = fs.readFileSync(jsonOut, 'utf8');
    const report = JSON.parse(raw);
    assert.equal(report.pass, true);
    assert.equal(report.abiProfile.abi, 5);
    assert.equal(report.abiProfile.capabilities, 0x7ffffffe);
    assert.equal(report.input.bytes, wasm.length);
    assert.equal(report.exports.expectedCount, 325);
    assert.equal(report.exports.actualCount, 325);
    assert.equal(report.brTwin.status, 'ok');
    assert.deepEqual(report.abiProbe, { status: 'ok', abiVersion: 5, capabilities: 0x7ffffffe, error: null });
    assert.equal(raw.includes(dir), false);
    assert.equal(raw.includes('D:\\') || raw.includes('D:/'), false);
    return dir;
  });
  assert.equal(fs.existsSync(createdDir), false, 'temp directory must be removed after the test');
});

test('CLI gate failure exits 1 with a full report (missing exports on a synthetic layout subset)', () => {
  withTempDir('m572-cli-fail-', (dir) => {
    const layoutEntries = [
      ...EXPECTED_EXPORTS.filter((e) => e.namespace === 'layout'),
      { name: 'memory', kind: 'memory' },
    ];
    const wasm = buildWasm({
      exports: layoutEntries.map((e) => ({ name: e.name, kind: e.kind })),
      globals: 0,
      functionBodies: layoutEntries.filter((e) => e.kind === 'function').map(() => [0x0b]),
    });
    const file = path.join(dir, 'layout-subset.wasm');
    fs.writeFileSync(file, wasm);
    const jsonOut = path.join(dir, 'report.json');
    const r = runCli([file, '--abi', '5', '--json-out', jsonOut]);
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /pass=false/);
    assert.match(r.stdout, /FAIL exports-missing/);
    const report = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    assert.equal(report.pass, false);
    assert.equal(report.exports.namespaces.layout.present, 54);
    assert.equal(report.exports.namespaces.layout.expected, 54);
    assert.equal(report.exports.namespaces.core.present, 0);
    assert.equal(report.input.label, 'layout-subset.wasm');
  });
});

test('CLI synthetic wrong-caps and ABI 1-4 wasm files exit 1 under --probe-abi and write full failing reports', () => {
  withTempDir('m572-cli-probe-', (dir) => {
    for (const [label, probe] of [
      ['abi1', { abiVersion: 1, capabilities: 0x7e }],
      ['abi2', { abiVersion: 2, capabilities: 0xffe }],
      ['abi3', { abiVersion: 3, capabilities: 0x1ffe }],
      ['abi4', { abiVersion: 4, capabilities: 0x7ffe }],
      ['wrong-caps', { abiVersion: 5, capabilities: 0x7e }],
    ]) {
      const wasmPath = path.join(dir, `${label}.wasm`);
      fs.writeFileSync(wasmPath, passingWasm(probe));
      const jsonOut = path.join(dir, `${label}.json`);
      const r = runCli([wasmPath, '--abi', '5', '--probe-abi', '--json-out', jsonOut]);
      assert.equal(r.status, 1, `${label}: ${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /FAIL abi-probe:abi-mismatch/);
      const report = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
      assert.equal(report.pass, false);
      assert.equal(report.abiProbe.status, 'abi-mismatch');
    }
  });
});

test('CLI --abi 1, 2, 3, 4 and malformed/missing input exit 2 (argument/input error, no report)', () => {
  withTempDir('m572-cli-struct-', (dir) => {
    const jsonOut = path.join(dir, 'report.json');
    const legacyAbiCases = [
      ['--abi', '1'],
      ['--abi', '2'],
      ['--abi', '3'],
      ['--abi', '4'],
      ['--abi=1'],
      ['--abi=4'],
    ];
    const validWasmPath = path.join(dir, 'ok.wasm');
    fs.writeFileSync(validWasmPath, passingWasm());
    for (const abiArgs of legacyAbiCases) {
      const r = runCli([validWasmPath, ...abiArgs, '--json-out', jsonOut]);
      assert.equal(r.status, 2, `args=${abiArgs.join(' ')} stdout=${r.stdout} stderr=${r.stderr}`);
      assert.equal(fs.existsSync(jsonOut), false);
    }

    const malformedPath = path.join(dir, 'corrupt.wasm');
    fs.writeFileSync(malformedPath, Buffer.from([0x00, 0x61, 0x73]));
    const corruptReport = runCli([malformedPath, '--json-out', path.join(dir, 'corrupt.json')]);
    assert.equal(corruptReport.status, 1, `${corruptReport.stdout}\n${corruptReport.stderr}`);
    assert.match(corruptReport.stdout, /FAIL (truncated-header|bad-magic)/);

    const cases = [
      [],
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
    const r = runCli([validWasmPath, validWasmPath]);
    assert.equal(r.status, 2, r.stderr);

    const before = fs.readFileSync(validWasmPath);
    const r2 = runCli([validWasmPath, '--json-out', validWasmPath]);
    assert.equal(r2.status, 2, r2.stderr);
    assert.deepEqual(fs.readFileSync(validWasmPath), before);
  });
});

test('CLI refuses reports/ output without --allow-reports-write; json-out == twin path refused', () => {
  withTempDir('m572-cli-reports-', (dir) => {
    const wasmPath = path.join(dir, 'core.wasm');
    fs.writeFileSync(wasmPath, passingWasm());
    const reportsJson = path.join(AUDIT_DIR, 'reports', 'm572-should-not-exist.json');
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

test('CLI refuses REPORTS/ uppercase variant on win32 (case-insensitive reports guard)', () => {
  if (process.platform !== 'win32') return;
  withTempDir('m572-cli-reports-case-', (dir) => {
    const wasmPath = path.join(dir, 'core.wasm');
    fs.writeFileSync(wasmPath, passingWasm());
    const reportsJson = path.join(AUDIT_DIR, 'REPORTS', 'm572-should-not-exist-case.json');
    try {
      const r = runCli([wasmPath, '--json-out', reportsJson]);
      assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
      assert.equal(fs.existsSync(reportsJson), false);
      const mixedJson = path.join(AUDIT_DIR, 'reports', 'm572-should-not-exist-mixed.json');
      const upperAuditDir = AUDIT_DIR.toUpperCase();
      const mixedPath = path.join(upperAuditDir, 'REPORTS', 'm572-should-not-exist-mixed.json');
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

test('CLI --expect-file overrides the pinned 325 list; malformed expect file exits 2', () => {
  withTempDir('m572-cli-expect-', (dir) => {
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
    const ok = runCli([wasmPath, '--abi', '5', '--expect-file', expectPath]);
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);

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

test('CLI twin modes: --br-required without twin exits 1; --br-off ignores a corrupt twin', () => {
  withTempDir('m572-cli-twin-', (dir) => {
    const wasmPath = path.join(dir, 'core.wasm');
    fs.writeFileSync(wasmPath, passingWasm());
    const required = runCli([wasmPath, '--abi', '5', '--br-required']);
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

test('parseArgs: default abi is 5, --abi 5 accepted, --abi 1-4 rejected; br-mode/duplicate/value rules', () => {
  assert.equal(parseArgs(['x.wasm']).abi, 5);
  assert.equal(parseArgs(['x.wasm', '--abi', '5']).abi, 5);
  assert.equal(parseArgs(['x.wasm', '--abi=5']).abi, 5);
  for (const v of ['1', '2', '3', '4', '0', '6']) {
    assert.throws(() => parseArgs(['x.wasm', '--abi', v]), /--abi/);
    assert.throws(() => parseArgs(['x.wasm', `--abi=${v}`]), /--abi/);
  }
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
