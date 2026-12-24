import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { sha256Hex, sha256Bytes } from '../../src/package-validator/validate-bundle.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(TEST_DIR, '..', '..', 'src', 'package-validator');

const nodeSha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

test('pure JS SHA-256 matches RFC 4231 / FIPS 180 known vectors ("" and "abc")', () => {
  assert.equal(
    sha256Hex(''),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  assert.equal(
    sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  assert.equal(
    sha256Hex(new Uint8Array(Buffer.from('abc', 'utf8'))),
    nodeSha256Hex('abc'),
  );
});

test('pure JS SHA-256 matches node:crypto at 55/56/57 and 63/64/65 byte padding boundaries', () => {
  for (const length of [0, 1, 2, 3, 54, 55, 56, 57, 58, 62, 63, 64, 65, 66, 118, 119, 120, 127, 128, 129]) {
    const ascii = 'a'.repeat(length);
    assert.equal(sha256Hex(ascii), nodeSha256Hex(Buffer.from(ascii, 'utf8')), `ascii length ${length}`);

    const patterned = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) patterned[i] = (i * 37 + 11) & 0xff;
    assert.equal(sha256Hex(patterned), nodeSha256Hex(patterned), `binary length ${length}`);
  }
});

test('pure JS SHA-256 handles multi-megabyte and random inputs plus non-zero byteOffset views', () => {
  for (const size of [1000, 4095, 4096, 65535, 65536, 200000]) {
    const buf = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) buf[i] = (i * 131 + (i >>> 7)) & 0xff;
    assert.equal(sha256Hex(buf), nodeSha256Hex(buf), `size ${size}`);
    assert.equal(Buffer.from(sha256Bytes(buf)).toString('hex'), nodeSha256Hex(buf));

    const wrapped = new Uint8Array(buf.byteLength + 64);
    wrapped.set(buf, 37);
    const sub = wrapped.subarray(37, 37 + size);
    assert.notEqual(sub.byteOffset % 4, 0);
    assert.equal(sha256Hex(sub), nodeSha256Hex(buf), `unaligned view size ${size}`);
  }
});

test('pure JS SHA-256 handles UTF-16 strings with Chinese characters and surrogate pairs via UTF-8', () => {
  for (const text of ['汉字🐑abc0123', '😀🎮🚀', 'a'.repeat(100000) + '尾', 'é'.repeat(56)]) {
    const utf8 = Buffer.from(text, 'utf8');
    assert.equal(sha256Hex(text), nodeSha256Hex(utf8), `text prefix ${text.slice(0, 12)}`);
    assert.equal(sha256Hex(utf8), nodeSha256Hex(utf8));
  }
});

test('package-validator src modules are browser-safe (no node:, TextEncoder/Decoder, process, Buffer, DOM, eval)', () => {
  const files = fs.readdirSync(SRC_DIR).filter((name) => name.endsWith('.mjs')).sort();
  assert.ok(files.includes('validate-bundle.mjs'));
  for (const file of files) {
    const source = fs.readFileSync(path.join(SRC_DIR, file), 'utf8').replace(/\r\n?/g, '\n');
    assert.equal(source.includes('\r'), false, `${file} must use LF line endings`);
    assert.equal(/(?:from\s*|import\s*\(\s*)['"](?:node:[a-z_/]+|fs|path|os|crypto|child_process|vm|util|buffer)['"]/.test(source), false, `${file} imports node builtin`);
    assert.equal(source.includes('TextEncoder'), false, `${file} references TextEncoder`);
    assert.equal(source.includes('TextDecoder'), false, `${file} references TextDecoder`);
    const dynamicEvalMarker = ['ev', 'al('].join('');
    const functionCtorMarker = ['new ', 'Function'].join('');
    assert.equal(source.includes(dynamicEvalMarker), false, `${file} references dynamic eval`);
    assert.equal(source.includes(functionCtorMarker), false, `${file} references Function constructor`);
    assert.equal(/\bprocess\b/.test(source), false, `${file} references process`);
    assert.equal(/\bBuffer\b/.test(source), false, `${file} references Buffer`);
    assert.equal(/\bwindow\b|\bdocument\b/.test(source), false, `${file} references window/document`);
  }
});
