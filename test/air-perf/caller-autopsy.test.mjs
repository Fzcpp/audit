import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  summarizeSyncCallers,
  shortUrlPath,
  formatCallFrame,
  formatSummary,
  DEFAULT_SYNC_APIS,
} from '../../tools/air-perf/caller-autopsy.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../../tools/air-perf/caller-autopsy.mjs');

function frame(functionName, url = '', lineNumber = 0) {
  return { functionName, url, lineNumber, columnNumber: 0, scriptId: '0' };
}

function buildThreeLayerProfile() {
  return {
    nodes: [
      { id: 1, callFrame: frame('(root)', '', 0), children: [2] },
      { id: 2, callFrame: frame('(program)', '', 0), children: [3] },
      { id: 3, callFrame: frame('root', 'https://example.test/js/app.js', 10), children: [4] },
      { id: 4, callFrame: frame('fnA', 'https://example.test/js/a.mjs', 20), children: [5, 9] },
      { id: 5, callFrame: frame('fnB', 'https://example.test/js/b.mjs', 30), children: [6, 7] },
      { id: 6, callFrame: frame('getParameter', '', 0), children: [] },
      { id: 7, callFrame: frame('checkFramebufferStatus', '', 0), children: [] },
      { id: 8, callFrame: frame('fnC', 'https://example.test/js/c.mjs', 40), children: [] },
      { id: 9, callFrame: frame('(garbage collector)', '', 0), children: [] },
    ],
    samples: [6, 6, 6, 6, 7, 8, 9],
    timeDeltas: [1000, 1000, 1000, 1000, 1000, 1000, 1000],
  };
}

test('summarizeSyncCallers: attributes 3-layer native getParameter sample to fnB <- fnA (depth 2)', () => {
  const profile = buildThreeLayerProfile();
  const summary = summarizeSyncCallers(profile, { depth: 2 });
  assert.equal(summary.totalSamples, 7);
  assert.equal(summary.totalIntervalMs, 7);
  const gp = summary.apiSummary.getParameter;
  assert.equal(gp.hits, 4);
  assert.equal(gp.pctOfAllSamples, 57.1);
  assert.equal(gp.topCallPaths.length, 1);
  assert.equal(gp.topCallPaths[0].stack, 'fnB @ js/b.mjs:31 <- fnA @ js/a.mjs:21');
  assert.equal(gp.topCallPaths[0].hits, 4);
  assert.equal(gp.topCallPaths[0].shareOfApi, 100);
  assert.equal(gp.topCallPaths[0].pctOfAllSamples, 57.1);
});

test('summarizeSyncCallers: default depth 3 collects root -> fnA -> fnB and skips empty-url native/sampler frames', () => {
  const profile = buildThreeLayerProfile();
  const summary = summarizeSyncCallers(profile);
  const stack = summary.apiSummary.getParameter.topCallPaths[0].stack;
  assert.equal(stack, 'fnB @ js/b.mjs:31 <- fnA @ js/a.mjs:21 <- root @ js/app.js:11');
  const cfb = summary.apiSummary.checkFramebufferStatus;
  assert.equal(cfb.hits, 1);
  assert.equal(cfb.pctOfAllSamples, 14.3);
  assert.equal(cfb.topCallPaths[0].stack, 'fnB @ js/b.mjs:31 <- fnA @ js/a.mjs:21 <- root @ js/app.js:11');
  assert.equal(summary.apiSummary.getError.hits, 0);
  assert.equal(summary.apiSummary.getError.pctOfAllSamples, 0);
  assert.deepEqual(summary.apiSummary.getError.topCallPaths, []);
});

test('summarizeSyncCallers: topCallPaths truncates to maxTopPaths sorted by hits desc', () => {
  const nodes = [
    { id: 1, callFrame: frame('root', 'http://h/js/app.js', 0), children: [2, 3, 4] },
    { id: 2, callFrame: frame('fnA', 'http://h/js/a.js', 1), children: [5] },
    { id: 3, callFrame: frame('fnB', 'http://h/js/b.js', 2), children: [6] },
    { id: 4, callFrame: frame('fnC', 'http://h/js/c.js', 3), children: [7] },
    { id: 5, callFrame: frame('getError', '', 0), children: [] },
    { id: 6, callFrame: frame('getError', '', 0), children: [] },
    { id: 7, callFrame: frame('getError', '', 0), children: [] },
  ];
  const profile = { nodes, samples: [5, 5, 5, 6, 6, 7] };
  const summary = summarizeSyncCallers(profile, { depth: 1, maxTopPaths: 2 });
  const ge = summary.apiSummary.getError;
  assert.equal(ge.hits, 6);
  assert.equal(ge.topCallPaths.length, 2);
  assert.deepEqual(ge.topCallPaths.map((p) => p.stack), [
    'fnA @ js/a.js:2',
    'fnB @ js/b.js:3',
  ]);
  assert.equal(ge.topCallPaths[0].hits, 3);
  assert.equal(ge.topCallPaths[0].shareOfApi, 50);
  assert.equal(ge.topCallPaths[0].pctOfAllSamples, 50);
  assert.equal(ge.topCallPaths[1].hits, 2);
  assert.equal(ge.topCallPaths[1].shareOfApi, 33.3);
});

test('summarizeSyncCallers: custom apis option filters and reports only requested apis', () => {
  const profile = buildThreeLayerProfile();
  const summary = summarizeSyncCallers(profile, { apis: ['checkFramebufferStatus'], depth: 1 });
  assert.deepEqual(Object.keys(summary.apiSummary), ['checkFramebufferStatus']);
  assert.equal(summary.apiSummary.checkFramebufferStatus.hits, 1);
  assert.equal(summary.apiSummary.checkFramebufferStatus.topCallPaths[0].stack, 'fnB @ js/b.mjs:31');
});

test('summarizeSyncCallers: empty profile and empty samples return all-zero structure without throwing', () => {
  for (const input of [null, undefined, {}, { nodes: [], samples: [] }, { nodes: null, samples: null }]) {
    const summary = summarizeSyncCallers(input);
    assert.equal(summary.totalSamples, 0);
    assert.equal(summary.totalIntervalMs, 0);
    for (const api of DEFAULT_SYNC_APIS) {
      assert.deepEqual(summary.apiSummary[api], { hits: 0, pctOfAllSamples: 0, topCallPaths: [] });
    }
  }
});

test('summarizeSyncCallers: malformed nodes (duplicate ids, dangling children, missing callFrame) do not throw', () => {
  const profile = {
    nodes: [
      { id: 1, callFrame: frame('fnA', 'https://x.test/a.js', 0), children: [999, 2] },
      { id: 1, callFrame: frame('dup', 'https://x.test/dup.js', 0), children: [] },
      { id: 2, callFrame: null, children: [3] },
      { id: 3, callFrame: frame('getUniform', '', 0), children: [] },
      null,
      { id: 'bad', callFrame: frame('getUniform', '', 0), children: [] },
    ],
    samples: [3, 12345, 'nope', null],
  };
  const summary = summarizeSyncCallers(profile);
  assert.equal(summary.totalSamples, 4);
  assert.equal(summary.apiSummary.getUniform.hits, 1);
  assert.equal(summary.apiSummary.getUniform.pctOfAllSamples, 25);
  // Native frame at id 2 has no callFrame, so the walk continues to fnA at id 1.
  assert.equal(summary.apiSummary.getUniform.topCallPaths[0].stack, 'fnA @ a.js:1');
});

test('summarizeSyncCallers: cyclic children references terminate and still attribute once', () => {
  const nodes = [
    { id: 1, callFrame: frame('fnA', 'https://x.test/a.js', 0), children: [2] },
    { id: 2, callFrame: frame('fnB', 'https://x.test/b.js', 0), children: [1, 3] },
    { id: 3, callFrame: frame('getParameter', '', 0), children: [2, 3] },
  ];
  const profile = { nodes, samples: [3, 3], timeDeltas: [2000, 3000] };
  const summary = summarizeSyncCallers(profile, { depth: 10 });
  assert.equal(summary.totalSamples, 2);
  assert.equal(summary.totalIntervalMs, 5);
  const gp = summary.apiSummary.getParameter;
  assert.equal(gp.hits, 2);
  assert.equal(gp.topCallPaths[0].stack, 'fnB @ b.js:1 <- fnA @ a.js:1');
});

test('summarizeSyncCallers: sampler loop frames and native intermediates are skipped while walking up', () => {
  const nodes = [
    { id: 1, callFrame: frame('jsRoot', 'https://x.test/src/app.js', 5), children: [2] },
    { id: 2, callFrame: frame('(idle)', '', 0), children: [3] },
    { id: 3, callFrame: frame('nativeHelper', '', 0), children: [4] },
    { id: 4, callFrame: frame('jsMid', 'https://x.test/src/mid.js', 9), children: [5] },
    { id: 5, callFrame: frame('getProgramParameter', '', 0), children: [] },
  ];
  const summary = summarizeSyncCallers({ nodes, samples: [5] }, { depth: 5 });
  const entry = summary.apiSummary.getProgramParameter;
  assert.equal(entry.hits, 1);
  assert.equal(entry.pctOfAllSamples, 100);
  assert.equal(entry.topCallPaths[0].stack, 'jsMid @ src/mid.js:10 <- jsRoot @ src/app.js:6');
});

test('shortUrlPath: strips origin, query, hash and keeps last 3 segments', () => {
  assert.equal(shortUrlPath('https://example.test/a/b/c/d/e.mjs?x=1#y'), 'c/d/e.mjs');
  assert.equal(shortUrlPath('http://localhost:8080/js/a.js'), 'js/a.js');
  assert.equal(shortUrlPath('webpack:///./src/foo/bar.js?abc'), 'src/foo/bar.js');
  assert.equal(shortUrlPath(''), '');
  assert.equal(shortUrlPath(null), '');
});

test('formatCallFrame: renders fn @ shortPath:1-based-line with anonymous fallback', () => {
  assert.equal(formatCallFrame(frame('fn', 'https://a.test/x/y/z.js', 0)), 'fn @ x/y/z.js:1');
  assert.equal(formatCallFrame(frame('', 'https://a.test/x.js', 41)), '(anonymous) @ x.js:42');
  assert.equal(formatCallFrame(null), '(anonymous) @ :1');
});

test('CLI --profile: prints summary and writes valid JSON output with exit 0', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caller-autopsy-test-'));
  try {
    const profilePath = path.join(tmpDir, 'profile.json');
    const outPath = path.join(tmpDir, 'nested', 'summary.json');
    fs.writeFileSync(profilePath, JSON.stringify(buildThreeLayerProfile()), 'utf8');

    const stdout = execFileSync(process.execPath, [
      CLI_PATH,
      '--profile', profilePath,
      '--out', outPath,
      '--depth', '2',
    ], { encoding: 'utf8' });

    assert.match(stdout, /totalSamples: 7/);
    assert.match(stdout, /getParameter: hits=4 \(57\.1% of all samples\)/);
    assert.match(stdout, /fnB @ js\/b\.mjs:31 <- fnA @ js\/a\.mjs:21/);

    const written = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(written.totalSamples, 7);
    assert.equal(written.totalIntervalMs, 7);
    assert.equal(written.apiSummary.getParameter.hits, 4);
    assert.equal(written.apiSummary.getParameter.pctOfAllSamples, 57.1);
    assert.equal(written.apiSummary.getParameter.topCallPaths[0].stack, 'fnB @ js/b.mjs:31 <- fnA @ js/a.mjs:21');
    assert.equal(written.apiSummary.getParameter.topCallPaths[0].shareOfApi, 100);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI: missing --profile and --url exits non-zero with usage on stderr', () => {
  let failed = false;
  try {
    execFileSync(process.execPath, [CLI_PATH], { encoding: 'utf8', stdio: 'pipe' });
  } catch (err) {
    failed = true;
    assert.equal(err.status, 2);
    assert.match(String(err.stderr), /Either --profile or --url is required/);
  }
  assert.equal(failed, true);
});

test('CLI: invalid profile JSON exits non-zero with failure message', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caller-autopsy-bad-'));
  try {
    const badPath = path.join(tmpDir, 'bad.json');
    fs.writeFileSync(badPath, '{not json', 'utf8');
    let failed = false;
    try {
      execFileSync(process.execPath, [CLI_PATH, '--profile', badPath], { encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      failed = true;
      assert.equal(err.status, 1);
      assert.match(String(err.stderr), /caller-autopsy failed/);
    }
    assert.equal(failed, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('formatSummary: handles all-zero summary without throwing', () => {
  const summary = summarizeSyncCallers({ nodes: [], samples: [] });
  const text = formatSummary(summary);
  assert.match(text, /totalSamples: 0/);
  assert.match(text, /getParameter: hits=0 \(0% of all samples\)/);
});
