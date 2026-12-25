import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  parseArgs,
  mainCli,
  HELP_TEXT,
  TOOL_ID,
  TOOL_VERSION,
  DEFAULT_WASM_PATH,
  SYSTEM_FONT_CANDIDATES,
  EXIT_CODES,
} from '../../tools/font-authority-verify/run.mjs';
import { buildLatinCjkFixtureFont } from '../../tools/font-authority-verify/fixtures.mjs';
import { REQUIRED_COVERAGE } from '../../tools/font-authority-verify/cases.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CLI_PATH = path.join(AUDIT_DIR, 'tools', 'font-authority-verify', 'run.mjs');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'font-authority-verify-'));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function makeIo() {
  const out = [];
  const err = [];
  return {
    out,
    err,
    io: {
      write: (s) => out.push(String(s)),
      writeErr: (s) => err.push(String(s)),
    },
  };
}

test('parseArgs defaults, accepted flags and strict rejection of unknown/incomplete flags', () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.help, false);
  assert.equal(defaults.jsonPath, null);
  assert.equal(defaults.noSystem, false);
  assert.equal(defaults.requireSystem, false);
  assert.deepEqual(defaults.extraFonts, []);
  assert.equal(defaults.wasmPath, DEFAULT_WASM_PATH);
  assert.equal(defaults.selfCheck, true);

  const parsed = parseArgs([
    '--no-system',
    '--json', 'out/report.json',
    '--font', 'a.ttf',
    '--font=b.ttf',
    '--wasm', 'custom.wasm',
    '--no-self-check',
  ]);
  assert.equal(parsed.noSystem, true);
  assert.equal(parsed.jsonPath, 'out/report.json');
  assert.deepEqual(parsed.extraFonts, ['a.ttf', 'b.ttf']);
  assert.equal(parsed.wasmPath, 'custom.wasm');
  assert.equal(parsed.selfCheck, false);
  assert.equal(parseArgs(['--fixtures-only']).noSystem, true);
  assert.equal(parseArgs(['--require-system']).requireSystem, true);

  for (const bad of [
    ['--unknown'],
    ['--unknown=1'],
    ['positional'],
    ['--json'],
    ['--font'],
    ['--wasm'],
    ['--out'],
    ['--json=--help'],
    ['--no-system=yes'],
  ]) {
    assert.throws(() => parseArgs(bad), undefined, `should reject ${JSON.stringify(bad)}`);
  }
  assert.equal(parseArgs(['--help']).help, true);
  assert.equal(parseArgs(['--no-system', '--help']).help, true);
});

test('HELP_TEXT documents CLI examples, exit codes, 0.01px tolerance and non-browser pixel scope', () => {
  assert.ok(HELP_TEXT.includes('node tools/font-authority-verify/run.mjs'));
  assert.ok(HELP_TEXT.includes('--no-system'));
  assert.ok(HELP_TEXT.includes('--json'));
  assert.ok(HELP_TEXT.includes('0.01'));
  assert.ok(HELP_TEXT.includes('exit'));
  assert.ok(HELP_TEXT.includes('像素'));
  assert.ok(HELP_TEXT.includes('浏览器'));
});

test('mainCli --no-system writes a complete passing report JSON with coverage, self-check and honest limitations', async () => {
  const dir = makeTmpDir();
  try {
    const jsonPath = path.join(dir, 'nested', 'report.json');
    const { out, err, io } = makeIo();
    const code = await mainCli(['--no-system', '--json', jsonPath], io);
    assert.equal(code, EXIT_CODES.OK, err.join(''));
    assert.ok(out.join('').includes('pass=true'));

    const report = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(report.tool, TOOL_ID);
    assert.equal(report.version, TOOL_VERSION);
    assert.equal(report.pass, true);
    assert.equal(report.exitCode, EXIT_CODES.OK);
    assert.equal(report.tolerancePx, 0.01);
    assert.equal(report.browserPixelsVerified, false);
    assert.equal(report.verificationScope, 'pure-node-public-api-coherence');
    assert.ok(report.environmentLabel.includes('纯 Node'));
    assert.ok(report.environmentLabel.includes('像素'));
    assert.ok(Array.isArray(report.limitations));
    assert.ok(report.limitations.some((l) => l.includes('像素') && l.includes('浏览器')));
    assert.ok(report.limitations.some((l) => l.includes('liga')));
    assert.equal(report.fixtures.length, 2);
    assert.ok(report.fixtures.every((f) => f.kind === 'pure-byte-fixture' && Number.isFinite(f.fontHash)));

    assert.ok(report.cases.length >= 9);
    const ids = new Set(report.cases.map((c) => c.id));
    for (const id of ['latin-sentence', 'latin-cjk-mixed', 'cjk-run', 'kerning-pair', 'empty-string', 'combining-acute', 'lone-high-surrogate', 'lone-low-surrogate', 'liga-ffi', 'missing-glyph-single-face']) {
      assert.ok(ids.has(id), `report case ${id}`);
    }
    for (const tag of REQUIRED_COVERAGE) {
      const cov = report.summary.coverage[tag];
      assert.ok(cov && cov.total > 0, `coverage ${tag} total > 0`);
      assert.equal(cov.failed, 0, `coverage ${tag} failed = 0`);
    }
    assert.equal(report.summary.failed, 0);
    assert.ok(report.summary.passed >= 9);
    assert.ok(report.summary.maxPenDeltaPx < 0.01);
    assert.ok(report.summary.maxAdvanceDeltaPx < 0.01);
    assert.ok(report.summary.maxWidthDeltaPx < 0.01);

    assert.equal(report.selfCheck.enabled, true);
    assert.equal(report.selfCheck.passed, true);
    assert.ok(report.selfCheck.negatives.length >= 5);
    assert.ok(report.selfCheck.negatives.every((n) => n.detected === true && n.pass === true));

    assert.equal(report.systemFonts.length, 0, '--no-system probes no system fonts');
    assert.ok(Array.isArray(report.cliExamples) && report.cliExamples.length > 0);
  } finally {
    cleanup(dir);
  }
});

test('optional system font input missing is an honest skip (FONT_NOT_FOUND); --require-system refuses with exit 2 and writes no report', async () => {
  const dir = makeTmpDir();
  try {
    const missingCandidates = [
      { id: 'system-missing-latin', label: 'Missing Latin', paths: [path.join(dir, 'does-not-exist-latin.ttf')], faceIndex: 0, fontSizePx: 16 },
      { id: 'system-missing-cjk', label: 'Missing CJK', paths: [path.join(dir, 'does-not-exist-cjk.ttc')], faceIndex: 0, fontSizePx: 16 },
    ];

    const jsonPath = path.join(dir, 'skip-report.json');
    const first = makeIo();
    const code = await mainCli(['--json', jsonPath], { ...first.io, systemFontCandidates: missingCandidates });
    assert.equal(code, EXIT_CODES.OK, first.err.join(''));
    const report = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(report.pass, true);
    assert.equal(report.systemFonts.length, 2);
    for (const entry of report.systemFonts) {
      assert.equal(entry.status, 'skipped');
      assert.equal(entry.reasonCode, 'FONT_NOT_FOUND');
      assert.ok(Array.isArray(entry.searchedPaths) && entry.searchedPaths.length === 1);
    }
    assert.ok(report.cases.every((c) => c.status === 'passed'));

    const requiredPath = path.join(dir, 'required-report.json');
    const second = makeIo();
    const codeRequired = await mainCli(['--require-system', '--json', requiredPath], { ...second.io, systemFontCandidates: missingCandidates });
    assert.equal(codeRequired, EXIT_CODES.INPUT_ERROR);
    assert.ok(second.err.join('').includes('SYSTEM_FONT_MISSING'));
    assert.equal(fs.existsSync(requiredPath), false, 'refusal writes no report');
  } finally {
    cleanup(dir);
  }
});

test('missing shaper wasm or missing explicit --font refuses honestly with exit 2 (no silent partial report)', async () => {
  const dir = makeTmpDir();
  try {
    const wasmMissing = path.join(dir, 'missing-shaper.wasm');
    const wasmReport = path.join(dir, 'wasm-report.json');
    const io1 = makeIo();
    const code1 = await mainCli(['--no-system', '--wasm', wasmMissing, '--json', wasmReport], io1.io);
    assert.equal(code1, EXIT_CODES.INPUT_ERROR);
    assert.ok(io1.err.join('').includes('SHAPER_WASM_MISSING'));
    assert.equal(fs.existsSync(wasmReport), false);

    const fontMissing = path.join(dir, 'missing-font.ttf');
    const fontReport = path.join(dir, 'font-report.json');
    const io2 = makeIo();
    const code2 = await mainCli(['--no-system', '--font', fontMissing, '--json', fontReport], io2.io);
    assert.equal(code2, EXIT_CODES.INPUT_ERROR);
    assert.ok(io2.err.join('').includes('FONT_INPUT_MISSING'));
    assert.equal(fs.existsSync(fontReport), false);

    const io3 = makeIo();
    const code3 = await mainCli(['--bogus-flag'], io3.io);
    assert.equal(code3, EXIT_CODES.INPUT_ERROR);
    assert.ok(io3.err.join('').length > 0);
  } finally {
    cleanup(dir);
  }
});

test('explicit --font input is consumed with the standard case matrix and passes on a pure-byte fixture file', async () => {
  const dir = makeTmpDir();
  try {
    const fontPath = path.join(dir, 'fixture-latin-cjk.ttf');
    fs.writeFileSync(fontPath, buildLatinCjkFixtureFont());
    const jsonPath = path.join(dir, 'extra-font-report.json');
    const { err, io } = makeIo();
    const code = await mainCli(['--no-system', '--font', fontPath, '--json', jsonPath], io);
    assert.equal(code, EXIT_CODES.OK, err.join(''));
    const report = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(report.pass, true);
    assert.equal(report.extraFonts.length, 1);
    assert.equal(report.extraFonts[0].status, 'tested');
    assert.equal(report.extraFonts[0].path, fontPath);
    assert.ok(report.extraFonts[0].fontHash !== undefined);
    const extraCases = report.cases.filter((c) => String(c.id).startsWith('extra-font-1:'));
    assert.ok(extraCases.length >= 7, `extra font cases executed: ${extraCases.length}`);
    assert.ok(extraCases.every((c) => c.status === 'passed'), JSON.stringify(extraCases.filter((c) => c.status !== 'passed')));
  } finally {
    cleanup(dir);
  }
});

test('default system probe is optional and honest on any host: tested entries pass or skipped entries carry FONT_NOT_FOUND', async () => {
  const dir = makeTmpDir();
  try {
    const jsonPath = path.join(dir, 'system-report.json');
    const { err, io } = makeIo();
    const code = await mainCli(['--json', jsonPath], io);
    assert.equal(code, EXIT_CODES.OK, err.join(''));
    const report = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(report.pass, true);
    assert.ok(Array.isArray(report.systemFonts));
    for (const entry of report.systemFonts) {
      assert.ok(entry.status === 'tested' || entry.status === 'skipped', `system entry status ${entry.status}`);
      if (entry.status === 'skipped') {
        assert.ok(entry.reasonCode === 'FONT_NOT_FOUND' || entry.reasonCode === 'FONT_LOAD_FAILED', `skip reasonCode ${entry.reasonCode}`);
        assert.ok(entry.reasonCode.length > 0);
      } else {
        assert.ok(Number.isFinite(entry.fontHash), 'tested system font carries fontHash');
        const sysCases = report.cases.filter((c) => String(c.id).startsWith(`${entry.id}:`));
        assert.ok(sysCases.length >= 7, `system font ${entry.id} cases executed`);
        assert.ok(sysCases.every((c) => c.status === 'passed'), `system font ${entry.id} all passed`);
      }
    }
    assert.ok(SYSTEM_FONT_CANDIDATES.length >= 2);
    assert.ok(SYSTEM_FONT_CANDIDATES.every((c) => Array.isArray(c.paths) && c.paths.length > 0));
  } finally {
    cleanup(dir);
  }
});

test('CLI subprocess: --help exit 0, --no-system run exit 0 with pass=true report, missing wasm exit 2, unknown flag exit 2', () => {
  const dir = makeTmpDir();
  try {
    const helpRun = spawnSync(process.execPath, [CLI_PATH, '--help'], {
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    });
    assert.equal(helpRun.status, 0, helpRun.stderr);
    assert.ok(helpRun.stdout.includes('font-authority-verify'));

    const jsonPath = path.join(dir, 'cli-report.json');
    const run = spawnSync(process.execPath, [CLI_PATH, '--no-system', '--json', jsonPath], {
      encoding: 'utf8',
      timeout: 90000,
      windowsHide: true,
    });
    assert.equal(run.status, 0, `${run.stderr}\n${run.stdout}`);
    assert.ok(run.stdout.includes('pass=true'));
    const report = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(report.pass, true);
    assert.equal(report.exitCode, 0);
    assert.equal(report.browserPixelsVerified, false);

    const missingWasm = spawnSync(process.execPath, [CLI_PATH, '--no-system', '--wasm', path.join(dir, 'nope.wasm')], {
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    });
    assert.equal(missingWasm.status, 2, `${missingWasm.stderr}\n${missingWasm.stdout}`);
    assert.ok(`${missingWasm.stderr}${missingWasm.stdout}`.includes('SHAPER_WASM_MISSING'));

    const badFlag = spawnSync(process.execPath, [CLI_PATH, '--definitely-not-a-flag'], {
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    });
    assert.equal(badFlag.status, 2, `${badFlag.stderr}\n${badFlag.stdout}`);
  } finally {
    cleanup(dir);
  }
});
