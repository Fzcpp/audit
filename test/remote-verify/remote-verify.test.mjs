import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  MIME_TYPES,
  STATIC_EXTENSIONS,
  assertNoCredentials,
  boxesToSnapshot,
  buildRemoteCleanupCommand,
  compareBoxSnapshots,
  containsCredentialPattern,
  isAllowedStaticExtension,
  mimeTypeForPath,
  parseFontRouteKey,
  parseNodeTestSummary,
  redactSensitive,
  redactString,
  resolveStaticPath,
  validateRemoteWorkDir,
} from '../../tools/remote-verify/lib/common.mjs';
import { createStaticServer } from '../../tools/remote-verify/static-server.mjs';
import {
  buildDeltaPlan,
  buildLayoutScenarios,
  runKernelCoreVerification,
} from '../../tools/remote-verify/scenarios.mjs';
import {
  HELP_TEXT,
  buildRemoteSetupScript,
  parseArgs,
  renderMarkdownReport,
} from '../../tools/remote-verify/run-remote-verify.mjs';
import { createAuditKernelSession } from '../../kernel/session.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const TOOLS_DIR = path.join(AUDIT_ROOT, 'tools', 'remote-verify');

function makeTempRoot(prefix = 'm84-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('MIME mapping covers all whitelisted extensions and only whitelists .html/.js/.mjs/.wasm/.json/.css', () => {
  assert.deepEqual([...STATIC_EXTENSIONS].sort(), ['.css', '.html', '.js', '.json', '.mjs', '.wasm']);
  assert.equal(mimeTypeForPath('kernel/session.mjs'), 'text/javascript; charset=utf-8');
  assert.equal(mimeTypeForPath('/tools/a.js'), 'text/javascript; charset=utf-8');
  assert.equal(mimeTypeForPath('crates/audit_layout_kernel.wasm'), 'application/wasm');
  assert.equal(mimeTypeForPath('page.html'), 'text/html; charset=utf-8');
  assert.equal(mimeTypeForPath('data.json'), 'application/json; charset=utf-8');
  assert.equal(mimeTypeForPath('style.css'), 'text/css; charset=utf-8');
  for (const ext of Object.keys(MIME_TYPES)) {
    assert.ok(STATIC_EXTENSIONS.includes(ext));
  }
  for (const forbidden of ['font.ttf', 'font.ttc', 'secret.pem', 'id_rsa', '.env', 'archive.tar.gz', 'script.sh', 'font.woff2']) {
    assert.equal(isAllowedStaticExtension(forbidden), false, forbidden);
    assert.equal(mimeTypeForPath(forbidden), null, forbidden);
  }
});

test('resolveStaticPath rejects ../ traversal, encoded traversal, backslash traversal and non-whitelist extensions', async () => {
  const root = makeTempRoot();
  try {
    fs.mkdirSync(path.join(root, 'kernel'), { recursive: true });
    fs.writeFileSync(path.join(root, 'kernel', 'ok.mjs'), 'export const ok = 1;\n');
    fs.writeFileSync(path.join(root, 'secret.txt'), 'do not serve');

    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm84-outside-'));
    try {
      fs.writeFileSync(path.join(outsideDir, 'outside.mjs'), 'export default 1;\n');

      assert.equal(resolveStaticPath(root, '/kernel/ok.mjs').ok, true);
      assert.equal(resolveStaticPath(root, '/kernel/ok.mjs?x=1#y').relativePath, 'kernel/ok.mjs');
      assert.equal(resolveStaticPath(root, '/secret.txt').status, 403);
      assert.equal(resolveStaticPath(root, '/missing.mjs').ok, true);

      const traversalUrls = [
        '/../outside.mjs',
        '/../../outside.mjs',
        '/kernel/../../outside.mjs',
        '/kernel/./../outside.mjs',
        '/%2e%2e/outside.mjs',
        '/%2E%2E/outside.mjs',
        '/.%2e/outside.mjs',
        '/%252e%252e/outside.mjs',
        '..\\outside.mjs',
        '/..\\outside.mjs',
        '\\..\\outside.mjs',
        '/kernel\\..\\..\\outside.mjs',
        '/%5c..%5coutside.mjs',
        '/%5C..%5Coutside.mjs',
        '/C:/Windows/win.ini.json',
        'kernel/ok.mjs',
        '/kernel/ok.mjs%00.json',
        '/kernel/%ZZ.mjs',
      ];
      for (const url of traversalUrls) {
        const decision = resolveStaticPath(root, url);
        assert.equal(decision.ok, false, `expected rejection for ${url}, got ${JSON.stringify(decision)}`);
      }
      const insideAbsStyle = resolveStaticPath(root, '/etc/passwd.json');
      assert.equal(insideAbsStyle.ok, true);
      assert.equal(insideAbsStyle.relativePath, 'etc/passwd.json');

      // Symlink escaping root must be rejected by the HTTP server end-to-end.
      try {
        fs.symlinkSync(path.join(outsideDir, 'outside.mjs'), path.join(root, 'kernel', 'link.mjs'));
        const srv = createStaticServer({ rootDir: root, fontFiles: [] });
        const { port } = await srv.listen(0, '127.0.0.1');
        try {
          const resp = await fetch(`http://127.0.0.1:${port}/kernel/link.mjs`);
          assert.equal(resp.status, 403);
        } finally {
          await srv.close();
        }
      } catch (err) {
        if (err && err.code && /EPERM|EACCES|ENOSYS/.test(err.code)) {
          // Windows without symlink privilege: skip symlink sub-check.
        } else {
          throw err;
        }
      }
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('font route parser only allows manifest and strict key.ext under /__fontbin__/', () => {
  assert.deepEqual(parseFontRouteKey('/__fonts__/manifest.json'), { type: 'manifest' });
  assert.deepEqual(parseFontRouteKey('/__fontbin__/dejavu-sans.ttf'), { type: 'font', key: 'dejavu-sans', ext: '.ttf' });
  assert.deepEqual(parseFontRouteKey('/__fontbin__/noto-sans-cjk.ttc'), { type: 'font', key: 'noto-sans-cjk', ext: '.ttc' });
  for (const bad of [
    '/__fonts__/../etc/passwd',
    '/__fontbin__/../dejavu-sans.ttf',
    '/__fontbin__/%2e%2e.ttf',
    '/__fontbin__/%5c..%5cx.ttf',
    '/__fontbin__/UPPER.ttf',
    '/__fontbin__/key.exe',
    '/__fontbin__/key.ttf.json',
    '/__fonts__/dejavu-sans.json',
  ]) {
    assert.equal(parseFontRouteKey(bad), null, bad);
  }
});

test('static HTTP server end-to-end on loopback: serves allowed files with correct MIME, rejects traversal/whitelist, serves fonts only from mapping', async () => {
  const root = makeTempRoot();
  try {
    fs.writeFileSync(path.join(root, 'session.mjs'), 'export const v = 42;\n');
    const wasmBytes = fs.readFileSync(path.join(AUDIT_ROOT, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm'));
    fs.writeFileSync(path.join(root, 'kernel.wasm'), wasmBytes);
    fs.writeFileSync(path.join(root, 'notes.txt'), 'hidden text');

    const srv = createStaticServer({ rootDir: root, fontFiles: [] });
    const { port } = await srv.listen(0, '127.0.0.1');
    try {
      const base = `http://127.0.0.1:${port}`;
      const okJs = await fetch(`${base}/session.mjs`);
      assert.equal(okJs.status, 200);
      assert.match(okJs.headers.get('content-type'), /^text\/javascript/);
      assert.match(await okJs.text(), /export const v = 42/);

      const okWasm = await fetch(`${base}/kernel.wasm`);
      assert.equal(okWasm.status, 200);
      assert.equal(okWasm.headers.get('content-type'), 'application/wasm');
      const ab = await okWasm.arrayBuffer();
      assert.equal(new Uint8Array(ab).byteLength, wasmBytes.byteLength);

      const manifest = await fetch(`${base}/__fonts__/manifest.json`);
      assert.equal(manifest.status, 200);
      assert.deepEqual(await manifest.json(), { fonts: [] });

      const rawRequest = (rawPath) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(await rawRequest('/..%2fpackage.json'), 403);
      assert.equal(await rawRequest('/..\\package.json'), 403);
      assert.equal(await rawRequest('/%2e%2e/%2e%2e/package.json'), 403);
      const traversal = await fetch(`${base}/..%2fpackage.json`);
      assert.equal(traversal.status, 403);
      const forbiddenExt = await fetch(`${base}/notes.txt`);
      assert.equal(forbiddenExt.status, 403);

      const unregisteredFont = await fetch(`${base}/__fontbin__/evil.ttf`);
      assert.equal(unregisteredFont.status, 403);

      const post = await fetch(`${base}/session.mjs`, { method: 'POST' });
      assert.equal(post.status, 405);

      assert.ok(srv.stats.rejected >= 3);
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('redactSensitive removes passwords, tokens, bearer headers, private keys, sshpass strings and non-loopback IPs; assertNoCredentials passes', () => {
  const dirty = {
    note: 'connect password: "SuperSecret123!" or sshpass -p MyPassWord99',
    token: 'ghp_1234567890abcdefghijklmno',
    nested: {
      apiKey: 'sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234',
      text: 'Authorization: Bearer abcdefghijklmno12345 and github_pat_11ABCDEFGHIJ_1234567890abcdef',
      privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc123\n-----END OPENSSH PRIVATE KEY-----',
      ip: 'server at 10.2.3.4 or 129.211.12.99; localhost 127.0.0.1',
    },
  };
  const cleaned = redactSensitive(dirty, ['SuperSecret123!', 'MyPassWord99']);
  const serialized = JSON.stringify(cleaned);
  assert.equal(serialized.includes('SuperSecret123!'), false);
  assert.equal(serialized.includes('MyPassWord99'), false);
  assert.equal(serialized.includes('ghp_1234567890'), false);
  assert.equal(serialized.includes('github_pat_'), false);
  assert.equal(serialized.includes('PRIVATE KEY'), false);
  assert.equal(serialized.includes('10.2.3.4'), false);
  assert.equal(serialized.includes('129.211.12.99'), false);
  assert.ok(serialized.includes('127.0.0.1'));
  assert.equal(containsCredentialPattern(serialized), false);
  assertNoCredentials(serialized);

  assert.throws(() => assertNoCredentials('token = "ghp_1234567890abcdefghijklmno"'));
});

test('validateRemoteWorkDir and buildRemoteCleanupCommand accept only ~/audit-work/m84-remote subtree', () => {
  for (const good of [
    '~/audit-work/m84-remote',
    '~/audit-work/m84-remote/run-1',
    '~/audit-work/m84-remote/run-1/sub_2',
    '/home/ubuntu/audit-work/m84-remote/run-1',
    '~/audit-work/m84-remote-upload',
  ]) {
    assert.equal(validateRemoteWorkDir(good).ok, true, good);
    const cmd = buildRemoteCleanupCommand(good);
    assert.equal(cmd.ok, true);
    assert.ok(cmd.command.includes('"$HOME/audit-work/m84-remote'));
    assert.ok(cmd.command.startsWith('rm -rf -- "$HOME/'));
    assert.ok(cmd.command.includes('test ! -d "$HOME/'));
    assert.equal(cmd.command.includes("'~"), false, 'tilde must not be single-quoted in cleanup command');
  }

  for (const bad of [
    '',
    '/',
    '~',
    '~/audit-work',
    '~/audit-work/m84-remote-other',
    '~/audit-work/m84-remote-upload/sub',
    '~/audit-work/m84-remote/..',
    '~/audit-work/m84-remote/./..',
    '~/audit-work/m84-remote && rm -rf /',
    '~/audit-work/m84-remote; touch /tmp/pwn',
    '/tmp/anything',
    '/root/audit-work/m84-remote',
    '~/audit-work/m84-remote/sub dir',
    '~/audit-work/m84-remote/back\\slash',
  ]) {
    assert.equal(validateRemoteWorkDir(bad).ok, false, bad);
    const cmd = buildRemoteCleanupCommand(bad);
    assert.equal(cmd.ok, false, bad);
    assert.equal(cmd.command, undefined);
  }

  const setup = buildRemoteSetupScript('~/audit-work/m84-remote/run-test');
  assert.equal(setup.includes('\r'), false);
  assert.ok(setup.includes('set -eu'));
  assert.ok(setup.includes('remote-runner.mjs'));
  assert.equal(setup.includes('git push'), false);
  assert.equal(setup.includes('sshpass'), false);
});

test('parseArgs defaults, flags, validation and --help dry-run via CLI', () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.host, 'audit-tencent');
  assert.equal(defaults.keepRemote, false);
  assert.equal(defaults.remoteDir, '~/audit-work/m84-remote');

  const custom = parseArgs(['--host', 'audit-tencent', '--keep-remote', '--remote-dir', '~/audit-work/m84-remote/test-x', '--out-dir', '/tmp/out']);
  assert.equal(custom.keepRemote, true);
  assert.equal(custom.remoteDir, '~/audit-work/m84-remote/test-x');
  assert.equal(custom.outDir, '/tmp/out');

  assert.throws(() => parseArgs(['--host', 'bad host; rm -rf /']));
  assert.throws(() => parseArgs(['--remote-dir', '/tmp']));

  const cli = spawnSync(process.execPath, [path.join(TOOLS_DIR, 'run-remote-verify.mjs'), '--help'], {
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout, HELP_TEXT);
  assert.match(cli.stdout, /--host <alias>/);
  assert.match(cli.stdout, /--keep-remote/);
});

test('orchestration source files use LF only, no eval(/new Function, and orchestrator spawns ssh/scp with BatchMode', () => {
  const files = [
    'run-remote-verify.mjs',
    'remote-runner.mjs',
    'browser-check.mjs',
    'browser-fixture.html',
    'scenarios.mjs',
    'static-server.mjs',
    'lib/common.mjs',
  ];
  for (const rel of files) {
    const raw = fs.readFileSync(path.join(TOOLS_DIR, rel), 'utf8');
    assert.equal(raw.includes('\r'), false, `${rel} must use LF only`);
    assert.equal(raw.includes('eval('), false, `${rel} must not contain eval(`);
    assert.equal(raw.includes('new Function'), false, `${rel} must not contain new Function`);
    assert.equal(raw.includes('sshpass'), false, `${rel} must not contain sshpass usage`);
  }
  const orch = fs.readFileSync(path.join(TOOLS_DIR, 'run-remote-verify.mjs'), 'utf8');
  assert.ok(orch.includes("'-o', 'BatchMode=yes'"));
  assert.ok(orch.includes("'scp'"));
  assert.ok(orch.includes("'ssh'"));

  // Modules imported by browser pages must be pure and browser-safe (no node: imports).
  for (const rel of ['lib/common.mjs', 'scenarios.mjs', 'browser-check.mjs']) {
    const raw = fs.readFileSync(path.join(TOOLS_DIR, rel), 'utf8');
    assert.equal(/from\s+['"]node:/.test(raw), false, `${rel} must not import node: builtins (loaded in browser)`);
    assert.equal(/import\(\s*['"]node:/.test(raw), false, `${rel} must not dynamic-import node: builtins`);
  }
});

test('parseNodeTestSummary extracts pass/fail/skipped counts and failure excerpts', () => {
  const sample = [
    '✔ ok test (1ms)',
    '✖ failing test (5ms)',
    '  error: expected 1 to equal 2',
    'ℹ tests 10',
    'ℹ pass 8',
    'ℹ fail 1',
    'ℹ cancelled 0',
    'ℹ skipped 1',
    'ℹ todo 0',
    'ℹ duration_ms 123.45',
  ].join('\n');
  const parsed = parseNodeTestSummary(sample);
  assert.equal(parsed.tests, 10);
  assert.equal(parsed.pass, 8);
  assert.equal(parsed.fail, 1);
  assert.equal(parsed.skipped, 1);
  assert.equal(parsed.durationMs, 123.45);
  assert.equal(parsed.failures.length, 1);
  assert.match(parsed.failures[0], /failing test/);
});

test('boxesToSnapshot and compareBoxSnapshots detect bit differences and exact parity', () => {
  const a = boxesToSnapshot({ nodeKeys: ['r'], x: [0], y: [0], w: [100], h: [40], contentX: [0], contentY: [0], contentW: [100], contentH: [40], baselineY: [14], lineCount: [2] });
  const b = boxesToSnapshot({ nodeKeys: ['r'], x: [0], y: [0], w: [100], h: [40], contentX: [0], contentY: [0], contentW: [100], contentH: [40], baselineY: [14], lineCount: [2] });
  assert.equal(compareBoxSnapshots(a, b).equal, true);
  b.r[3] = 40.000001;
  const cmp = compareBoxSnapshots(a, b);
  assert.equal(cmp.equal, false);
  assert.equal(cmp.bitExact, false);
  assert.ok(cmp.maxAbsError > 0);
});

test('buildDeltaPlan + buildCleanDescriptorFromPlan and real wasm runKernelCoreVerification pass 100 deltas in Node', async () => {
  const scenarios = buildLayoutScenarios();
  assert.equal(scenarios.length, 3);
  for (const s of scenarios) {
    assert.ok(s.descriptor.nodes.length >= 2);
  }

  const wasmPath = path.join(AUDIT_ROOT, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
  const wasmBytes = fs.readFileSync(wasmPath);
  const core = await runKernelCoreVerification(wasmBytes, createAuditKernelSession, { deltaRounds: 100 });
  assert.deepEqual(core.errors, []);
  assert.equal(core.ok, true, JSON.stringify({
    delta100: core.delta100,
    memoryGrowth: core.memoryGrowth,
  }));
  assert.equal(core.delta100.rounds, 100);
  assert.equal(core.delta100.vsCleanFull.maxAbsError, 0);
  assert.equal(core.memoryGrowth.memoryGrew, true);
});

test('browser-check module is importable in Node without touching window and exposes runBrowserVerification function', async () => {
  const mod = await import('../../tools/remote-verify/browser-check.mjs');
  assert.equal(typeof mod.runBrowserVerification, 'function');
  assert.equal(typeof globalThis.window, 'undefined');
});

test('renderMarkdownReport renders valid Chinese markdown from minimal report and stays credential-free', () => {
  const md = renderMarkdownReport({
    finishedAt: '2026-12-25T00:00:00.000Z',
    gitCommit: 'abc123',
    overallPass: true,
    environment: { distro: 'Ubuntu 24.04.4 LTS', osRelease: '6.8.0', arch: 'x86_64', nodeVersion: 'v22.14.0', cpuCount: 4, totalMemoryBytes: 8 * 1024 ** 3, hostAlias: 'audit-tencent' },
    cargo: { installed: false, note: '服务器未装 Rust，仅测已提交的 dist/*.wasm' },
    npmTest: { exitCode: 0, durationMs: 20000, summary: { tests: 1200, pass: 1200, fail: 0, skipped: 0, cancelled: 0, todo: 0, failures: [] } },
    nodeSelfContained: { layoutWasmByteLength: 672211, fontWasmByteLength: 105858, layoutKernel: { mount: { allNonZeroOk: true }, delta100: { nonOkCount: 0, vsCleanFull: { maxAbsError: 0, bitExact: true }, inputCapacityStable: true, inputCapacityFirst: 8192, inputCapacityLast: 8192 }, memoryGrowth: { memoryBytesAfterDeltas: 1048576, memoryBytesAfterBigText: 2097152, memoryGrew: true, bigCompareVsCleanFull: { maxAbsError: 0 } }, dispose: { afterDisposeHasTree: false, mountAfterDisposeThrows: true } }, fontShaperRealFonts: [{ ok: true }] },
    browser: { chromiumVersion: '140.0.7339.16', pageErrorCount: 0, consoleErrorCount: 0, result: { userAgent: 'HeadlessChrome', wasmInstantiateKinds: { layout: { instantiateStreaming: true }, TextEncoderNative: true }, kernel: { mount: { allNonZeroOk: true }, delta100: { nonOkCount: 0, resyncCount: 0, vsCleanFull: { maxAbsError: 0, bitExact: true }, inputCapacityFirst: 8192, inputCapacityLast: 8192, memoryBytesBefore: 1048576, memoryBytesAfterDeltas: 1048576, memoryBytesAfterBig: 2097152, detachedError: null }, memoryGrowth: { bigCompareVsCleanFull: { maxAbsError: 0 }, postGrowDeltaVsClean: { maxAbsError: 0 } }, dispose: { afterDisposeHasTree: false, mountAfterDisposeThrows: true } }, fonts: [] } },
    crossEnvironment: {},
    browserFindings: [],
    remoteCleanup: { keptRemote: false, validationOk: true, exitCode: 0 },
  });
  assert.match(md, /M84 远端 Linux Chromium 自有内核与字体度量验证报告/);
  assertNoCredentials(md);
});
