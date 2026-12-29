/**
 * M1481: FontAsset (FAF1) codec relocated to the runtime src module.
 *
 * The canonical pure-JS implementation now lives in
 * `src/air-font/font-asset.mjs` (pure ESM, zero node: imports) so runtime
 * code can consume the read-only FAF1 format without importing a tools/
 * path (INV-18). `tools/font-asset-bake/font-asset-format.mjs` is a thin
 * explicit re-export wrapper; this suite proves:
 *   1. the src module is runtime-hygienic (no node:/tools imports, no
 *      eval/new Function, no TextEncoder/TextDecoder/Buffer dependency,
 *      LF-only line endings);
 *   2. both import paths expose the exact same 15 exports with strict
 *      === reference parity (constants and functions);
 *   3. the src module works standalone when imported as a data: URL
 *      (zero-import module, no loader hooks, no Node globals needed);
 *   4. src and tools encoders produce byte-identical output for a rich
 *      sample asset (legacy px-shaped sample pinned to explicit version 1
 *      since M159 flipped the encode default to v2), both match the
 *      committed Rust fixture bytes, and decode round-trips deep-equal
 *      across all three paths;
 *   5. the tools wrapper forwards to src (contains the relative src path
 *      and no implementation body of its own).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as srcNs from '../../src/air-font/font-asset.mjs';
import * as toolsNs from '../../tools/font-asset-bake/font-asset-format.mjs';

const SRC_URL = new URL('../../src/air-font/font-asset.mjs', import.meta.url);
const TOOLS_URL = new URL('../../tools/font-asset-bake/font-asset-format.mjs', import.meta.url);
const FIXTURE_URL = new URL(
  '../../crates/audit-layout-kernel/tests/fixtures/font_asset_v1.faf1',
  import.meta.url,
);

const EXPECTED_EXPORTS = [
  'FONT_ASSET_MAGIC',
  'FONT_ASSET_VERSION',
  'FONT_ASSET_HEADER_BYTES',
  'FONT_ASSET_FLAG_HAS_XHEIGHT',
  'FONT_ASSET_FLAG_HAS_KERN',
  'FONT_ASSET_FLAG_HAS_COVERAGE',
  'FONT_ASSET_ADVANCE_MODE_CODEPOINT',
  'FONT_ASSET_KERN_RECORD_BYTES',
  'FONT_ASSET_INTERVAL_BYTES',
  'fnv1a32Bytes',
  'encodeFontAsset',
  'decodeFontAsset',
  'advanceForCodePoint',
  'kernForPair',
  'codePointInIntervals',
].slice().sort();

function readSrcBytes() {
  return readFileSync(SRC_URL);
}

function toBuffer(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// Rich sample asset: ASCII + CJK + astral code points, kern pairs (incl. an
// object-form entry), coverage + prohibit intervals, non-binary-exact
// advances to pin f32 rounding, and a real xHeight. This is the legacy
// v1 px-shaped input; since M159 the bare encode default is v2 (which
// requires units-based fields and would reject this shape), so the sample
// pins version: 1 explicitly to keep exercising the v1 path and the
// committed Rust fixture parity below.
function richSampleAsset() {
  return {
    version: 1,
    unitsPerEm: 2048,
    fontSizePx: 16,
    ascent: 1638 / 128,
    descent: 410 / 128,
    lineGap: 67 / 128,
    xHeight: 1082 / 128,
    faceIndex: 3,
    fontHash: 0x5eedfa11,
    codePoints: [0x20, 0x41, 0x42, 0x56, 0x61, 0x7e, 0xbd, 0x3001, 0x4e2d, 0x1f600, 0x10ffff],
    advances: [5.125, 10.5, 10.25, 11.0, 8.75, 8.5, 0.7, 16, 16, 16.0625, 12],
    kernPairs: [
      [0x41, 0x56, -1.25],
      { left: 0x20, right: 0x41, value: -0.5 },
      [0x10ffff, 0x10fffe, -0.25],
    ],
    coverageIntervals: [
      { start: 0x20, end: 0x7e },
      [0xd7b0, 0xd7ff],
      { start: 0x4e00, end: 0x9fff },
    ],
    prohibitStartIntervals: [[0x3001, 0x3002], [0x30fb, 0x30fe]],
    prohibitEndIntervals: [{ start: 0xff08, end: 0xff08 }],
  };
}

test('M1481 src/air-font/font-asset.mjs is runtime-hygienic (no node:/tools imports, no eval, no TextEncoder/TextDecoder, LF only)', () => {
  const rawBytes = readSrcBytes();
  const text = rawBytes.toString('utf8');

  assert.ok(!rawBytes.includes(0x0d), 'src/air-font/font-asset.mjs must use LF line endings (no CR bytes)');

  // Import hygiene: the module must have zero imports at all. Static,
  // side-effect, and dynamic forms are all banned so no Node or tools/
  // dependency can creep back in.
  assert.equal(/^\s*import\s/m.test(text), false, 'src module must contain no import statements');
  assert.equal(/\bimport\s*\(/.test(text), false, 'src module must contain no dynamic import()');
  assert.equal(/\bfrom\s*["']node:/.test(text), false, 'src module must not import node: modules');
  assert.equal(/\bfrom\s*["'][^"']*tools\//.test(text), false, 'src module must not import from a tools/ path');
  assert.equal(/\brequire\s*\(/.test(text), false, 'src module must not use require()');

  assert.equal(/\beval\s*\(/.test(text), false, 'src module must not contain eval() (WeChat JSVM ban)');
  assert.equal(/\bnew\s+Function\b/.test(text), false, 'src module must not contain new Function (WeChat JSVM ban)');

  // Pure-JS codec: no TextEncoder/TextDecoder/Buffer globals. (Header prose
  // mentions these words in backtick-free sentences; strip block comments so
  // the prohibition targets executable code, matching sibling hygiene tests.)
  const codeOnly = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/\bTextEncoder\b/.test(codeOnly), false, 'src module code must not reference TextEncoder');
  assert.equal(/\bTextDecoder\b/.test(codeOnly), false, 'src module code must not reference TextDecoder');
  assert.equal(/\bBuffer\b/.test(codeOnly), false, 'src module code must not reference Buffer');
  assert.match(codeOnly, /\bUint8Array\b/, 'src module code uses Uint8Array');
  assert.match(codeOnly, /\bDataView\b/, 'src module code uses DataView');
});

test('M1481 tools wrapper forwards every export from the src module and carries no implementation', () => {
  const wrapper = readFileSync(TOOLS_URL, 'utf8');
  assert.ok(!wrapper.includes('\r'), 'tools wrapper must use LF line endings');
  assert.match(
    wrapper,
    /from\s+["']\.\.\/\.\.\/src\/air-font\/font-asset\.mjs["']/,
    'tools wrapper must re-export from "../../src/air-font/font-asset.mjs"',
  );
  for (const name of EXPECTED_EXPORTS) {
    assert.match(wrapper, new RegExp(`\\b${name}\\b`), `tools wrapper must list export ${name}`);
  }
  assert.equal(/\bfunction\s+encodeFontAsset\b/.test(wrapper), false, 'wrapper must not re-implement encodeFontAsset');
  assert.equal(/\bfunction\s+decodeFontAsset\b/.test(wrapper), false, 'wrapper must not re-implement decodeFontAsset');
  assert.equal(/new\s+DataView/.test(wrapper), false, 'wrapper must not contain codec implementation code');
});

test('M1481 src and tools namespaces have identical export sets with strict === parity', () => {
  const srcKeys = Object.keys(srcNs).sort();
  const toolsKeys = Object.keys(toolsNs).sort();
  assert.deepEqual(srcKeys, EXPECTED_EXPORTS, 'src module must export exactly the 15 FAF1 names');
  assert.deepEqual(toolsKeys, EXPECTED_EXPORTS, 'tools wrapper must export exactly the 15 FAF1 names');
  assert.equal(srcKeys.length, 15);
  for (const key of EXPECTED_EXPORTS) {
    assert.ok(Object.prototype.hasOwnProperty.call(srcNs, key), `src namespace has ${key}`);
    assert.ok(Object.prototype.hasOwnProperty.call(toolsNs, key), `tools namespace has ${key}`);
    assert.equal(srcNs[key], toolsNs[key], `${key} must be strictly === across src/tools import paths`);
  }
  // Constant values pinned independently of the parity check above.
  assert.equal(srcNs.FONT_ASSET_MAGIC, 'FAF1');
  assert.equal(srcNs.FONT_ASSET_VERSION, 2);
  assert.equal(srcNs.FONT_ASSET_HEADER_BYTES, 128);
  assert.equal(srcNs.FONT_ASSET_FLAG_HAS_XHEIGHT, 1);
  assert.equal(srcNs.FONT_ASSET_FLAG_HAS_KERN, 2);
  assert.equal(srcNs.FONT_ASSET_FLAG_HAS_COVERAGE, 4);
  assert.equal(srcNs.FONT_ASSET_ADVANCE_MODE_CODEPOINT, 1);
  assert.equal(srcNs.FONT_ASSET_KERN_RECORD_BYTES, 16);
  assert.equal(srcNs.FONT_ASSET_INTERVAL_BYTES, 8);
});

test('M1481 src module encodes/decodes standalone via data: URL import (zero Node globals)', async () => {
  const srcCode = readSrcBytes().toString('utf8');
  const dataUrl = `data:text/javascript;base64,${Buffer.from(srcCode, 'utf8').toString('base64')}`;
  const isolated = await import(dataUrl);

  assert.deepEqual(Object.keys(isolated).sort(), EXPECTED_EXPORTS);
  assert.equal(isolated.FONT_ASSET_MAGIC, 'FAF1');
  assert.equal(isolated.FONT_ASSET_HEADER_BYTES, 128);

  const asset = richSampleAsset();
  const isolatedBytes = isolated.encodeFontAsset(asset);
  const srcBytes = srcNs.encodeFontAsset(asset);
  assert.equal(Buffer.compare(toBuffer(isolatedBytes), toBuffer(srcBytes)), 0, 'isolated data: module must encode byte-identically to the src import');

  const decoded = isolated.decodeFontAsset(isolatedBytes);
  assert.deepEqual(decoded, srcNs.decodeFontAsset(srcBytes));
  assert.equal(isolated.advanceForCodePoint(decoded, 0x41), 10.5);
  assert.equal(isolated.advanceForCodePoint(decoded, 0xbd), Math.fround(0.7));
  assert.equal(isolated.advanceForCodePoint(decoded, 0x9999), undefined);
  assert.equal(isolated.kernForPair(decoded, 0x41, 0x56), -1.25);
  assert.equal(isolated.kernForPair(decoded, 0x41, 0x42), 0);
  assert.equal(isolated.codePointInIntervals(decoded.coverageIntervals, 0x41), true);
  assert.equal(isolated.codePointInIntervals(decoded.coverageIntervals, 0x7f), false);
  assert.equal(
    isolated.fnv1a32Bytes(isolatedBytes, srcNs.FONT_ASSET_HEADER_BYTES, isolatedBytes.byteLength),
    srcNs.fnv1a32Bytes(srcBytes, srcNs.FONT_ASSET_HEADER_BYTES, srcBytes.byteLength),
  );
});

test('M1481 src and tools encoders are byte-identical on a rich sample and round-trip deep-equal', () => {
  const asset = richSampleAsset();
  const fromSrc = srcNs.encodeFontAsset(asset);
  const fromTools = toolsNs.encodeFontAsset(asset);
  assert.equal(Buffer.compare(toBuffer(fromSrc), toBuffer(fromTools)), 0, 'src and tools encoders must produce identical bytes');

  const decodedSrc = srcNs.decodeFontAsset(fromSrc);
  const decodedTools = toolsNs.decodeFontAsset(fromTools);
  assert.deepEqual(decodedSrc, decodedTools);
  assert.deepEqual(decodedSrc.codePoints, asset.codePoints.slice().sort((a, b) => a - b));
  assert.equal(srcNs.advanceForCodePoint(decodedSrc, 0x4e2d), 16);
  assert.equal(srcNs.kernForPair(decodedSrc, 0x10ffff, 0x10fffe), -0.25);
  assert.equal(srcNs.codePointInIntervals(decodedSrc.prohibitStartIntervals, 0x30fc), true);
  assert.equal(srcNs.codePointInIntervals(decodedSrc.prohibitEndIntervals, 0xff08), true);
  assert.equal(decodedSrc.xHeight, Math.fround(1082 / 128));
  assert.equal(decodedSrc.hasXHeight, true);
  assert.equal(decodedSrc.faceIndex, 3);
  assert.equal(
    decodedSrc.flags,
    srcNs.FONT_ASSET_FLAG_HAS_XHEIGHT | srcNs.FONT_ASSET_FLAG_HAS_KERN | srcNs.FONT_ASSET_FLAG_HAS_COVERAGE,
  );

  // Missing-xHeight sentinel survives the relocation identically.
  const noX = srcNs.encodeFontAsset({ ...asset, xHeight: null });
  const decodedNoX = toolsNs.decodeFontAsset(noX);
  assert.equal(decodedNoX.xHeight, null);
  assert.equal(decodedNoX.hasXHeight, false);
});

const EXPECTED_URL = new URL(
  '../../crates/audit-layout-kernel/tests/fixtures/font_asset_v1.expected.json',
  import.meta.url,
);

test('M1481+M159 committed Rust v1 fixture bytes still decode and match the src encoder via explicit version 1', () => {
  // Tie the src encoder to the committed M1470 binary without importing the
  // sync suite (which would re-register its tests): decode the committed
  // fixture, check it against the committed expected JSON, then re-encode
  // the decoded asset via both import paths and require byte identity.
  // Since M159 a bare encodeFontAsset(decodedV1) still routes to v1 because
  // the decoded object carries version: 1 itself; slide the version field
  // away and the same object must fail closed on the v2 default (v1 px
  // tables without units fields), never silently emit v1 bytes.
  const committed = new Uint8Array(readFileSync(FIXTURE_URL));
  const expected = JSON.parse(readFileSync(EXPECTED_URL, 'utf8'));

  const decodedSrc = srcNs.decodeFontAsset(committed);
  const decodedTools = toolsNs.decodeFontAsset(committed);
  assert.deepEqual(decodedSrc, expected.decoded, 'src decoder must match committed expected JSON');
  assert.deepEqual(decodedTools, decodedSrc, 'tools decoder must match src decoder on the fixture');

  const reencodedSrc = srcNs.encodeFontAsset(decodedSrc);
  const reencodedTools = toolsNs.encodeFontAsset(decodedTools);
  assert.equal(
    Buffer.compare(toBuffer(reencodedSrc), toBuffer(committed)),
    0,
    'src encoder must reproduce committed font_asset_v1.faf1 byte-for-byte',
  );
  assert.equal(
    Buffer.compare(toBuffer(reencodedTools), toBuffer(committed)),
    0,
    'tools wrapper encoder must reproduce committed font_asset_v1.faf1 byte-for-byte',
  );

  // v1 decode compatibility (D-3 migration window) stays read-only: the
  // legacy fixture decodes to version 1 above, while the bare default
  // encode path is v2 and rejects the version-less v1 px shape fail-closed.
  const versionlessV1 = { ...decodedSrc };
  delete versionlessV1.version;
  assert.throws(
    () => srcNs.encodeFontAsset(versionlessV1),
    (err) => {
      assert.ok(err instanceof RangeError || err instanceof TypeError, `expected RangeError/TypeError, got ${err && err.name}`);
      assert.match(err.message, /advancesUnits/);
      return true;
    },
    'version-less v1 px asset must fail closed on the v2 default encode',
  );
  assert.throws(
    () => toolsNs.encodeFontAsset(versionlessV1),
    /advancesUnits/,
    'tools wrapper must fail closed identically on the v2 default encode',
  );
});
