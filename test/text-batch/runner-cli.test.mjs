import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  parseRunnerArgs,
  resolveReportDir,
  resolveStaticFile,
  USAGE,
} from '../../tools/text-batch/run-text-batch.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(__dirname, '..', '..');
const RUNNER = path.join(AUDIT_DIR, 'tools', 'text-batch', 'run-text-batch.mjs');
const PROTO_DIR = path.join(AUDIT_DIR, 'prototypes', 'text-batch');
const DEFAULT_REPORT_DIR = path.join(AUDIT_DIR, 'reports', 'text-batch');

function spawnRunner(args, env = {}) {
  return spawnSync(process.execPath, [RUNNER, ...args], {
    encoding: 'utf8',
    timeout: 20000,
    env: { ...process.env, ...env },
  });
}

test('parseRunnerArgs accepts no args as remote mode with default report dir', () => {
  const parsed = parseRunnerArgs([], {});
  assert.equal(parsed.mode, 'remote');
  assert.equal(parsed.reportDir, DEFAULT_REPORT_DIR);
  assert.equal(parsed.help, false);
});

test('parseRunnerArgs accepts --local with spaced and equals report-dir forms', () => {
  assert.equal(parseRunnerArgs(['--local'], {}).mode, 'local');
  assert.equal(parseRunnerArgs(['--report-dir', '/tmp/tb-out'], {}).reportDir, path.resolve('/tmp/tb-out'));
  assert.equal(parseRunnerArgs(['--report-dir=/tmp/tb-out-eq', '--local'], {}).mode, 'local');
  assert.equal(parseRunnerArgs(['--report-dir=/tmp/tb-out-eq'], {}).reportDir, path.resolve('/tmp/tb-out-eq'));
  assert.equal(parseRunnerArgs(['--local', '--report-dir', 'relative/out'], {}).reportDir, path.resolve('relative/out'));
});

test('parseRunnerArgs rejects missing, empty, or next-flag report-dir values instead of falling back silently', () => {
  assert.throws(() => parseRunnerArgs(['--report-dir'], {}), /--report-dir requires a directory value/);
  assert.throws(() => parseRunnerArgs(['--report-dir='], {}), /--report-dir requires a directory value/);
  assert.throws(() => parseRunnerArgs(['--report-dir', '--local'], {}), /--report-dir requires a directory value/);
  assert.throws(() => parseRunnerArgs(['--report-dir', ''], {}), /--report-dir requires a directory value/);
});

test('parseRunnerArgs rejects unknown flags and positionals with exit-code errors', () => {
  assert.throws(
    () => parseRunnerArgs(['--bogus'], {}),
    (err) => err && err.code === 'E_USAGE' && /unknown argument/.test(err.message),
  );
  assert.throws(() => parseRunnerArgs(['--local', '--help=1'], {}), /unknown argument/);
  assert.throws(() => parseRunnerArgs(['positional'], {}), /unknown argument/);
});

test('parseRunnerArgs honors TEXT_BATCH_REPORT_DIR only when no CLI value is present', () => {
  assert.equal(parseRunnerArgs(['--local'], { TEXT_BATCH_REPORT_DIR: '/tmp/env-out' }).reportDir, path.resolve('/tmp/env-out'));
  assert.equal(parseRunnerArgs(['--local'], { TEXT_BATCH_REPORT_DIR: '' }).reportDir, DEFAULT_REPORT_DIR);
  assert.equal(parseRunnerArgs(['--report-dir', '/tmp/cli-out'], { TEXT_BATCH_REPORT_DIR: '/tmp/env-out' }).reportDir, path.resolve('/tmp/cli-out'));
  const parsed = parseRunnerArgs(['--help'], {});
  assert.equal(parsed.help, true);
});

test('parseRunnerArgs expands a leading tilde in equals, spaced, and env report-dir values (P1-1 regression)', () => {
  const home = os.homedir();
  assert.equal(parseRunnerArgs(['--report-dir=~/x/y', '--local'], {}).reportDir, path.join(home, 'x', 'y'));
  assert.equal(parseRunnerArgs(['--report-dir', '~/x/y'], {}).reportDir, path.join(home, 'x', 'y'));
  assert.equal(parseRunnerArgs(['--report-dir=~'], {}).reportDir, home);
  assert.equal(parseRunnerArgs(['--local'], { TEXT_BATCH_REPORT_DIR: '~/env-out' }).reportDir, path.join(home, 'env-out'));
});

test('resolveReportDir expands a leading tilde but keeps absolute and relative paths intact', () => {
  const home = os.homedir();
  assert.equal(resolveReportDir({ cliDir: '~/x', envDir: null, defaultDir: '/tmp/c', cwd: '/base' }), path.join(home, 'x'));
  assert.equal(resolveReportDir({ cliDir: '~', envDir: null, defaultDir: '/tmp/c', cwd: '/base' }), home);
  assert.equal(resolveReportDir({ cliDir: null, envDir: '~/env', defaultDir: '/tmp/c', cwd: '/base' }), path.join(home, 'env'));
  // A mid-path tilde is an ordinary relative segment, not a home anchor.
  assert.equal(resolveReportDir({ cliDir: 'rel/~/x', envDir: null, defaultDir: '/tmp/c', cwd: '/base' }), path.resolve('/base', 'rel', '~', 'x'));
});

test('resolveReportDir keeps CLI precedence and resolves relative paths against cwd', () => {
  assert.equal(resolveReportDir({ cliDir: '/tmp/a', envDir: '/tmp/b', defaultDir: '/tmp/c', cwd: '/base' }), path.resolve('/tmp/a'));
  assert.equal(resolveReportDir({ cliDir: null, envDir: '/tmp/b', defaultDir: '/tmp/c', cwd: '/base' }), path.resolve('/tmp/b'));
  assert.equal(resolveReportDir({ cliDir: null, envDir: '', defaultDir: '/tmp/c', cwd: '/base' }), path.resolve('/tmp/c'));
  assert.equal(resolveReportDir({ cliDir: 'rel', envDir: null, defaultDir: '/tmp/c', cwd: '/base' }), path.resolve('/base', 'rel'));
});

test('resolveStaticFile serves only files under PROTO_DIR and rejects traversal', () => {
  assert.equal(resolveStaticFile('/app.mjs', PROTO_DIR), path.join(PROTO_DIR, 'app.mjs'));
  assert.equal(resolveStaticFile('/', PROTO_DIR), path.join(PROTO_DIR, 'index.html'));
  assert.equal(resolveStaticFile('/index.html', PROTO_DIR), path.join(PROTO_DIR, 'index.html'));
  assert.equal(resolveStaticFile('/subdir/../index.html', PROTO_DIR), path.join(PROTO_DIR, 'index.html'));
  assert.equal(resolveStaticFile('/%2e%2e/secret', PROTO_DIR), null);
  assert.equal(resolveStaticFile('/../secret', PROTO_DIR), null);
  // Encoded leading slashes are stripped, so the result stays confined inside PROTO_DIR (404 in practice).
  assert.equal(resolveStaticFile('/%2fetc%2fpasswd', PROTO_DIR), path.join(PROTO_DIR, 'etc', 'passwd'));
});

test('resolveStaticFile rejects malformed percent encoding without throwing', () => {
  assert.equal(resolveStaticFile('/100%.html', PROTO_DIR), null);
  assert.equal(resolveStaticFile('/%zz', PROTO_DIR), null);
  assert.equal(resolveStaticFile('/app.mjs%00.png', PROTO_DIR), null);
});

test('USAGE documents both modes and exit behavior', () => {
  assert.ok(USAGE.includes('--local'));
  assert.ok(USAGE.includes('--remote'));
  assert.ok(USAGE.includes('--help'));
  assert.ok(USAGE.includes('--report-dir'));
  assert.ok(USAGE.includes('TEXT_BATCH_REPORT_DIR'));
});

test('runner --help prints usage to stdout and exits 0 without launching a browser', () => {
  const res = spawnRunner(['--help']);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes('Usage:'));
  assert.ok(res.stdout.includes('--local'));
  const res2 = spawnRunner(['-h']);
  assert.equal(res2.status, 0, res2.stderr);
  assert.ok(res2.stdout.includes('Usage:'));
});

test('runner rejects unknown arguments with exit 2 and usage on stderr', () => {
  const res = spawnRunner(['--bogus']);
  assert.equal(res.status, 2);
  assert.ok(res.stderr.includes('unknown argument'));
  assert.ok(res.stderr.includes('Usage:'));
  assert.ok(!res.stderr.includes('[browser-lock]'));
});

test('runner rejects a bare --report-dir with exit 2 instead of falling back to the default directory', () => {
  const res = spawnRunner(['--local', '--report-dir']);
  assert.equal(res.status, 2);
  assert.ok(res.stderr.includes('--report-dir requires a directory value'));
  assert.ok(!fs.existsSync(path.join(DEFAULT_REPORT_DIR, 'text-batch-results.json.tmp')));
  const res2 = spawnRunner(['--local', '--report-dir=']);
  assert.equal(res2.status, 2);
  assert.ok(res2.stderr.includes('--report-dir requires a directory value'));
});

test('runner import has no side effects: it does not start a browser or a remote run', () => {
  const child = spawnSync(process.execPath, ['-e', `
    import(${JSON.stringify(`file://${RUNNER.replaceAll('\\', '/')}`)}).then((mod) => {
      if (typeof mod.parseRunnerArgs !== 'function') { console.error('missing parseRunnerArgs'); process.exit(3); }
      if (typeof mod.resolveStaticFile !== 'function') { console.error('missing resolveStaticFile'); process.exit(4); }
      console.log('IMPORT_OK');
    }).catch((err) => { console.error(err && err.stack || err); process.exit(1); });
  `], { encoding: 'utf8', timeout: 20000 });
  assert.equal(child.status, 0, child.stderr);
  assert.ok(child.stdout.includes('IMPORT_OK'));
  assert.ok(!child.stdout.includes('browser-lock'));
  assert.ok(!child.stderr.includes('browser-lock'));
});

test('runner --local without Playwright fails honestly with exit 1 and names the missing dependency', { skip: Boolean(process.env.NODE_PATH) }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm167-tb-'));
  try {
    const res = spawnRunner(['--local', '--report-dir', tmp], { NODE_PATH: '' });
    assert.equal(res.status, 1, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.ok((res.stderr + res.stdout).includes('playwright') || (res.stderr + res.stdout).includes('Cannot resolve'));
    assert.ok(!fs.existsSync(path.join(tmp, 'text-batch-results.json')), 'no fabricated results on failure');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
