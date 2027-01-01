import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractCharsetFromSite } from '../../tools/air-font-bake/charset.mjs';

function scanJs(source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'charset-hex-'));
  try {
    fs.writeFileSync(path.join(dir, 'game.js'), source, 'utf8');
    return new Set(extractCharsetFromSite(dir, { excludeControlChars: true }).codePoints);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('charset decodes JS \\xNN two-digit hex escapes including \\xB7 middle dot', () => {
  const set = scanJs('const s = "\\xB7\\xD7\\x41\\u4E2D\\u{1F600}";');
  assert.equal(set.has(0xB7), true, 'U+00B7 from \\xB7');
  assert.equal(set.has(0xD7), true, 'U+00D7 from \\xD7');
  assert.equal(set.has(0x41), true, 'U+0041 from \\x41');
  assert.equal(set.has(0x4E2D), true);
  assert.equal(set.has(0x1F600), true);
});

test('charset does not decode escaped backslash-xB7 as U+00B7', () => {
  const set = scanJs('const literal = "\\\\xB7";');
  assert.equal(set.has(0xB7), false);
});

test('charset handles malformed \\x escapes without dropping adjacent text', () => {
  const set = scanJs('"\\xZZ \\x4 \\xB7中"');
  assert.equal(set.has(0xB7), true);
  assert.equal(set.has(0x4E2D), true);
});
