import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTyporaRoot } from './helpers.mjs';

const SRC_IR_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'ir');
const AUDIT_DIR = path.resolve(SRC_IR_DIR, '..', '..');

test('audit/LICENSE is a byte-identical copy of PolyForm Noncommercial 1.0.0 LICENSE', (t) => {
  let typoraRoot;
  try {
    typoraRoot = resolveTyporaRoot();
  } catch {
    t.skip('external sibling typora-wt-audit/games not present in this checkout');
    return;
  }
  const auditLicense = readFileSync(path.join(AUDIT_DIR, 'LICENSE'));
  const sourceLicense = readFileSync(path.join(typoraRoot, 'LICENSE'));
  assert.equal(auditLicense.byteLength, sourceLicense.byteLength);
  assert.deepEqual(auditLicense, sourceLicense);
  assert.equal(auditLicense.toString('utf8').startsWith('# PolyForm Noncommercial License 1.0.0\r\n'), true, 'CRLF bytes preserved verbatim');
});

test('all audit/src/ir/*.mjs sources contain no eval(, new Function, or native text codec references', () => {
  const files = readdirSync(SRC_IR_DIR).filter((name) => name.endsWith('.mjs')).sort();
  const expected = ['bytes.mjs', 'container.mjs', 'lk2-patch.mjs', 'slots.mjs'];
  for (const name of expected) assert.ok(files.includes(name), `missing ${name}`);

  for (const file of files) {
    const source = readFileSync(path.join(SRC_IR_DIR, file), 'utf8');
    assert.equal(source.includes('eval('), false, `${file} must not contain 'eval('`);
    assert.equal(source.includes('new Function'), false, `${file} must not contain 'new Function'`);
    assert.equal(source.includes('TextEncoder'), false, `${file} must not reference TextEncoder`);
    assert.equal(source.includes('TextDecoder'), false, `${file} must not reference TextDecoder`);
  }
});
