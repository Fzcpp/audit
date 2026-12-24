import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(__dirname, '../../src/text-l1');
const SRC_FILES = ['font-generation.mjs', 'advance-cache.mjs', 'pen-run.mjs'];

test('text-l1 src files contain zero Node builtins, zero TextEncoder/TextDecoder, zero eval/new Function, zero DOM/canvas access, zero JSON.stringify', () => {
  const forbiddenPatterns = [
    { name: 'node: import', re: /node:[a-z_]+/ },
    { name: 'bare builtin import/require', re: /\b(?:import|require)\s*\(?\s*['"](?:fs|path|child_process|os|crypto|http|https|url|util|buffer)['"]/ },
    { name: 'eval(', re: /\beval\s*\(/ },
    { name: 'Function(', re: /\bnew\s+Function\b|\bFunction\s*\(/ },
    { name: 'TextEncoder', re: /\bTextEncoder\b/ },
    { name: 'TextDecoder', re: /\bTextDecoder\b/ },
    { name: 'document.', re: /\bdocument\s*\./ },
    { name: 'measureText call in src', re: /\bmeasureText\s*\(/ },
    { name: 'JSON.stringify', re: /\bJSON\s*\.\s*stringify\b/ },
    { name: 'Proxy', re: /\bnew\s+Proxy\b/ },
  ];
  for (const file of SRC_FILES) {
    const full = join(SRC_DIR, file);
    assert.ok(existsSync(full), `${file} exists`);
    const src = readFileSync(full, 'utf8');
    for (const { name, re } of forbiddenPatterns) {
      assert.equal(re.test(src), false, `${file} must not contain ${name}`);
    }
  }
});

test('optional read-only baseline cross-check: verify measure.js prefixAdvancesOf and glyphAdvanceOf line anchors in typora-wt-audit if present', (t) => {
  let gitCommonDir = '';
  try {
    gitCommonDir = execSync('git rev-parse --path-format=absolute --git-common-dir', {
      cwd: __dirname,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    gitCommonDir = '';
  }
  const candidates = [];
  if (process.env.AUDIT_TYPORA_ROOT) candidates.push(process.env.AUDIT_TYPORA_ROOT);
  if (gitCommonDir) candidates.push(join(dirname(gitCommonDir), 'typora-wt-audit'));
  candidates.push(resolve(__dirname, '../../../typora-wt-audit'));

  const found = candidates.find((dir) => dir && existsSync(join(dir, 'src/text/measure.js')));
  if (!found) {
    t.skip('typora-wt-audit read-only baseline not present');
    return;
  }

  const measureSrc = readFileSync(join(found, 'src/text/measure.js'), 'utf8');
  const lines = measureSrc.split(/\r?\n/);
  assert.match(lines[627], /ctx\.measureText\(ch\)\.width/, 'baseline measure.js:628 glyphAdvanceOf measures single character ch');
  assert.match(lines[659], /drawn\.slice\(0, consumed\)/, 'baseline measure.js:660 prefixAdvancesOf slices growing prefix');
  assert.match(lines[663], /ctx\.measureText\(prefix\)\.width/, 'baseline measure.js:664 prefixAdvancesOf calls measureText(prefix)');
});
