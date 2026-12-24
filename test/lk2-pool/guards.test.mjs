import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'lk2-pool');

test('src/lk2-pool modules are browser/wx-safe pure JS: no node: builtins, dynamic code, native codecs, or DOM globals', () => {
  const files = readdirSync(SRC_DIR).filter((name) => name.endsWith('.mjs')).sort();
  assert.deepEqual(files, ['node-id-allocator.mjs', 'tree-key-allocator.mjs']);
  for (const file of files) {
    const raw = readFileSync(path.join(SRC_DIR, file), 'utf8');
    assert.equal(raw.includes('\r'), false, `${file} uses LF line endings`);
    const source = raw.replace(/\r\n?/g, '\n');
    assert.equal(/from\s+['"]node:/.test(source), false, `${file} must not import node: builtins`);
    assert.equal(/import\s*\(\s*['"]node:/.test(source), false, `${file} must not dynamically import node: builtins`);
    assert.equal(/\brequire\s*\(/.test(source), false, `${file} must not call require()`);
    assert.equal(source.includes('eval('), false, `${file} must not contain eval(`);
    assert.equal(source.includes('new Function'), false, `${file} must not contain new Function`);
    assert.equal(source.includes('TextEncoder'), false, `${file} must not reference TextEncoder`);
    assert.equal(source.includes('TextDecoder'), false, `${file} must not reference TextDecoder`);
    assert.equal(/\bwindow\b|\bdocument\b/.test(source), false, `${file} must not depend on window/document globals`);
  }
});
