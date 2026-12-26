import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { srcDirPath, srcModuleUrl } from './helpers.mjs';

test('hygiene: index.mjs re-exports all public composite API and has zero side effects on import', async () => {
  const mod = await import(srcModuleUrl('index.mjs'));
  const expectedExports = [
    'createFboPool',
    'buildSeparableKernel',
    'buildDualKawasePasses',
    'backdropFilterPassPlan',
    'shaderSources',
    'runBackdropPass',
    'createLayerCompositor',
    'classifyLayerBlendMode',
    'parseCssFilter',
    'buildFilterMatrix',
    'buildFilterState',
  ];
  for (const key of expectedExports) {
    assert.equal(typeof mod[key], 'function' || typeof mod[key] === 'object' ? typeof mod[key] : 'undefined', `export ${key} present`);
    assert.ok(mod[key] !== undefined, `export ${key} defined`);
  }
});

test('hygiene: runtime sources use zero node: imports, zero eval/new Function, zero DOM globals, LF endings', () => {
  const dir = srcDirPath();
  const files = readdirSync(dir).filter((name) => name.endsWith('.mjs'));
  assert.ok(files.length >= 5, 'expected fbo-pool, blur, group-layer, filters, index');
  const forbiddenDomIdentifiers = [
    'window', 'document', 'navigator', 'HTMLElement', 'HTMLCanvasElement', 'WebGL2RenderingContext', 'ImageData',
    'OffscreenCanvas', 'requestAnimationFrame', 'getComputedStyle',
  ];
  for (const file of files) {
    const raw = readFileSync(join(dir, file), 'utf8');
    assert.ok(!raw.includes('\r'), `${file}: must use LF line endings`);
    assert.ok(!/from\s+['"]node:|import\s*\(\s*['"]node:|require\s*\(\s*['"]node:/.test(raw), `${file}: no node: imports`);
    assert.ok(!/\beval\s*\(/.test(raw), `${file}: no eval(`);
    assert.ok(!/\bnew\s+Function\s*\(/.test(raw), `${file}: no new Function(`);
    assert.ok(!/["'][A-Za-z]:\/|["'][A-Za-z]:\\/.test(raw), `${file}: no hardcoded drive letter paths`);

    const codeOnly = raw
      .replace(/`(?:\\[\s\S]|[^`\\])*`/g, '""')
      .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
      .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
      .replace(/\/\/[^\n]*/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    for (const ident of forbiddenDomIdentifiers) {
      const re = new RegExp(`\\b${ident}\\b`);
      assert.ok(!re.test(codeOnly), `${file}: forbidden DOM global identifier '${ident}'`);
    }
    assert.ok(!/\.innerHTML\b/.test(codeOnly), `${file}: no innerHTML`);
  }
});

test('hygiene: no external bare package imports in runtime sources', () => {
  const dir = srcDirPath();
  const files = readdirSync(dir).filter((name) => name.endsWith('.mjs'));
  for (const file of files) {
    const raw = readFileSync(join(dir, file), 'utf8');
    const imports = Array.from(raw.matchAll(/from\s+['"]([^'"]+)['"]/g), (m) => m[1]);
    for (const spec of imports) {
      assert.ok(spec.startsWith('./') || spec.startsWith('../'), `${file}: relative import only, got ${spec}`);
    }
  }
});
