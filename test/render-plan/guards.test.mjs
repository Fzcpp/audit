import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'render-plan');

test('all render-plan modules exist and are pure JS with no Node built-ins or eval/Function', () => {
  const files = readdirSync(SRC_DIR).filter((name) => name.endsWith('.mjs')).sort();
  const expected = ['batch-key.mjs', 'order-ib.mjs', 'order.mjs', 'visibility.mjs'];
  for (const name of expected) assert.ok(files.includes(name), `missing src/render-plan/${name}`);

  for (const file of files) {
    const source = readFileSync(path.join(SRC_DIR, file), 'utf8');
    assert.equal(/from\s+['"]node:/.test(source), false, `${file} must not import node: built-ins`);
    assert.equal(/import\s*\(\s*['"]node:/.test(source), false, `${file} must not dynamically import node: built-ins`);
    assert.equal(source.includes('require('), false, `${file} must not call require()`);
    assert.equal(source.includes('eval('), false, `${file} must not contain eval(`);
    assert.equal(source.includes('new Function'), false, `${file} must not contain new Function`);
    assert.equal(/\bFunction\s*\(/.test(source), false, `${file} must not construct Function`);
    assert.equal(source.includes('TextEncoder'), false, `${file} must not reference TextEncoder`);
    assert.equal(source.includes('TextDecoder'), false, `${file} must not reference TextDecoder`);
    assert.equal(source.includes('Math.random'), false, `${file} must not use Math.random`);
    assert.equal(source.includes('Date.now'), false, `${file} must not use Date.now`);
    assert.equal(/\bprocess\./.test(source), false, `${file} must not reference process`);
  }
});
