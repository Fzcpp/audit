import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(here, '..', '..', 'src', 'air-audio');
const testDir = here;

function hasDrivePath(text) {
  return text.split('\n').some((line) => /^['"`\s]*[A-Za-z]:[/\\]/.test(line));
}

function listMjs(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.mjs'))
    .sort()
    .map((name) => join(dir, name));
}

function stripCommentsAndStrings(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

test('air-audio src modules have zero node: imports, bare DOM globals, eval/new Function, drive paths, and use LF', () => {
  const files = listMjs(srcDir);
  assert.ok(files.length >= 3, 'expected shim, audio and errors modules');

  const forbiddenPatterns = [
    /(?:from|import)\s*['"]node:/,
    /import\s*\(\s*['"]node:/,
    /\brequire\s*\(/,
    /\beval\s*\(/,
    /new\s+Function\s*\(/,
    /(?<![\w$.])document\s*[.[]/,
    /(?<![\w$.])window\s*[.[]/,
    /(?<![\w$.])navigator\s*[.[]/,
    /(?<![\w$.])AudioBuffer\s*\(/,
    /(?<![\w$.])AudioContext\s*\(/,
    /\bHTMLElement\b/,
    /\bHTMLAudioElement\b/,
    /(?<![\w$.])performance\s*\.\s*now\s*\(/,
    /\bprocess\s*\.\s*(?:exit|env)\b/,
    /\bBuffer\b/,
  ];

  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    assert.equal(raw.includes('\r'), false, `${file} must use LF line endings`);
    assert.equal(hasDrivePath(raw), false, `${file} must not hardcode drive-letter paths`);
    const forbiddenAutomation = new RegExp(['play' + 'wright', 'pup' + 'peteer'].join('|'));
    assert.equal(forbiddenAutomation.test(raw), false, `${file} must not reference browser automation libraries`);

    const code = stripCommentsAndStrings(raw);
    for (const pattern of forbiddenPatterns) {
      assert.equal(pattern.test(code), false, `${file} must not match ${pattern}`);
    }

    for (const m of raw.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const spec = m[1];
      assert.ok(spec.startsWith('./'), `${file} has disallowed import "${spec}"`);
    }
  }
});

test('air-audio test files have LF endings, no eval or drive paths', () => {
  const files = listMjs(testDir);
  assert.ok(files.length >= 2, 'expected shim and hygiene tests');
  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    assert.equal(raw.includes('\r'), false, `${file} must use LF line endings`);
    assert.equal(raw.includes('eval' + '('), false, `${file} must not contain eval literal`);
    assert.equal(/new\s+Function\s*\(/.test(raw), false, `${file} must not use new Function`);
    assert.equal(hasDrivePath(raw), false, `${file} must not hardcode drive-letter paths`);
    for (const m of raw.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const spec = m[1];
      assert.ok(
        spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('node:'),
        `${file} has disallowed import ${spec}`,
      );
      if (spec.startsWith('node:')) {
        assert.ok(
          ['node:test', 'node:assert/strict', 'node:fs', 'node:path', 'node:url'].includes(spec),
          `${file} imports disallowed builtin ${spec}`,
        );
      }
    }
  }
});

test('shim.mjs exports createAudioShim and errors.mjs exports error codes with zero side effects', async () => {
  const mod = await import(pathToFileURL(join(srcDir, 'shim.mjs')).href);
  const errors = await import(pathToFileURL(join(srcDir, 'errors.mjs')).href);
  assert.equal(typeof mod.createAudioShim, 'function');
  assert.equal(mod.default, mod.createAudioShim);
  assert.equal(typeof errors.AIR_AUDIO_ERROR_CODES, 'object');
  assert.ok(Object.isFrozen(errors.AIR_AUDIO_ERROR_CODES));
  assert.equal(errors.AIR_AUDIO_ERROR_CODES.INVALID_ARGUMENT, 'ERR_AIR_AUDIO_INVALID_ARGUMENT');
  const shim = mod.createAudioShim();
  assert.equal(typeof shim.AudioContext, 'function');
  const ctx = new shim.AudioContext();
  assert.equal(ctx.state, 'running');
  shim.dispose();
});
