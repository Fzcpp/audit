import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractCharsetFromSite } from '../../tools/air-font-bake/charset.mjs';

function scanSite(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'charset-ent-css-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    return new Set(extractCharsetFromSite(dir, { excludeControlChars: true }).codePoints);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('charset decodes CSS backslash hex escapes in content strings (\\2197 arrow icon)', () => {
  const set = scanSite({ 'styles.css': '.icon::before { content: "\\2197 "; } .b::after { content: "\\00B7"; }' });
  assert.equal(set.has(0x2197), true, 'U+2197 from CSS \\2197 escape');
  assert.equal(set.has(0xB7), true, 'U+00B7 from CSS \\00B7 escape');
});

test('charset decodes HTML numeric and common named entities', () => {
  const set = scanSite({ 'index.html': '<p>&middot; &#8599; &#xB7; &times; &rarr;</p>' });
  assert.equal(set.has(0xB7), true);
  assert.equal(set.has(0x2197), true, 'U+2197 from &#8599;');
  assert.equal(set.has(0xD7), true, 'U+00D7 from &times;');
  assert.equal(set.has(0x2192), true, 'U+2192 from &rarr;');
});

test('charset CSS escapes do not swallow hex text immediately following non-space terminator', () => {
  const set = scanSite({ 'x.css': '.x { content: "\\2d 5"; }' });
  assert.equal(set.has(0x2D), true, 'hyphen from \\2d escape');
  assert.equal(set.has(0x35), true, 'literal 5 preserved after single space terminator');
});
