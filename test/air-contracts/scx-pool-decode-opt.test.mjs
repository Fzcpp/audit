import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as currentNamespace from '../../src/air-contracts/style-side-tables-kernel-codec.mjs';

const BASELINE_SHA = '1d9c7063593848c37db4be84c0d1eb9646527444';
const SOURCE_REL = 'src/air-contracts/style-side-tables-kernel-codec.mjs';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const HOOK_NAMES = [
  'decodeScxPool',
  'decodeScxUtf8',
  'decodeStyleExtrasTableUncached',
  'decodeStyleCustomPropsTableUncached',
  'decodeSst1SideTablesUncached',
  'scx1Error',
  'scr1Error',
  'sstError',
];

async function loadCodecVariant(source, tag) {
  const moduleUrl = new URL(`../../${SOURCE_REL}`, import.meta.url);
  const rewritten = source.replace(
    /from\s+(['"])(\.{1,2}\/[^'"]+)\1/g,
    (_, quote, specifier) => `from ${quote}${new URL(specifier, moduleUrl).href}${quote}`,
  ) + `\nexport const __optHooks = { ${HOOK_NAMES.join(', ')} };\nexport const __variantTag = ${JSON.stringify(tag)};\n`;
  return import(`data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`);
}

const baselineSource = execFileSync('git', ['show', `${BASELINE_SHA}:${SOURCE_REL}`], {
  cwd: ROOT,
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
});
const currentDiskSource = readFileSync(new URL(`../../${SOURCE_REL}`, import.meta.url), 'utf8');
const baselineMod = await loadCodecVariant(baselineSource, 'baseline');
const currentMod = await loadCodecVariant(currentDiskSource, 'current');
const currentHooks = currentMod.__optHooks;
const baselineHooks = baselineMod.__optHooks;

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BOUNDARY_LENGTHS = [0, 1, 2, 3, 255, 256, 257, 511, 512, 1023, 1024, 1025, 2048, 4097, 5000];

function randomCodePoint(rng, mode) {
  const r = rng();
  if (mode === 'ascii') {
    if (r < 0.05) return 0;
    if (r < 0.1) return 1 + Math.floor(rng() * 31);
    return 32 + Math.floor(rng() * 95);
  }
  if (mode === 'cn') {
    return rng() < 0.1 ? 0x3000 + Math.floor(rng() * 0x40) : 0x4e00 + Math.floor(rng() * 0x800);
  }
  if (mode === 'emoji') {
    return rng() < 0.85 ? 0x1f300 + Math.floor(rng() * 0x700) : 0x1f1e6 + Math.floor(rng() * 26);
  }
  if (r < 0.4) return randomCodePoint(rng, 'ascii');
  if (r < 0.65) return randomCodePoint(rng, 'cn');
  if (r < 0.85) return randomCodePoint(rng, 'emoji');
  const edge = [0x7f, 0x80, 0x7ff, 0x800, 0xd7ff, 0xe000, 0xffff, 0x10000, 0x10ffff][Math.floor(rng() * 9)];
  return edge;
}

function randomString(rng, length, mode) {
  let out = '';
  const chunk = [];
  for (let i = 0; i < length; i += 1) {
    const cp = randomCodePoint(rng, mode);
    if (cp > 0xffff) {
      const v = cp - 0x10000;
      chunk.push(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff));
    } else {
      chunk.push(cp);
    }
    if (chunk.length >= 512) {
      out += String.fromCharCode(...chunk.splice(0, chunk.length));
    }
  }
  if (chunk.length > 0) out += String.fromCharCode(...chunk);
  return out;
}

function buildPoolBlob(strings, headerBytes, magic) {
  const encoded = strings.map((s) => Buffer.from(s, 'utf8'));
  const poolBytes = encoded.reduce((acc, b) => acc + 4 + b.length, 0);
  const paddedPool = Math.ceil(poolBytes / 4) * 4;
  const bytes = new Uint8Array(headerBytes + paddedPool);
  bytes.set([...magic].map((c) => c.charCodeAt(0)), 0);
  const view = new DataView(bytes.buffer);
  let offset = headerBytes;
  for (const b of encoded) {
    view.setUint32(offset, b.length, true);
    offset += 4;
    bytes.set(b, offset);
    offset += b.length;
  }
  return { bytes, poolBytes, poolEnd: headerBytes + poolBytes, rowsOffset: headerBytes + paddedPool };
}

const SCX_HEADER_BYTES = 24;
const SCX_ROW_BYTES = 192;
const F32_SLOTS = [6, 7, 8, 15, 16, 17, 21, 25, 26, 28, 30, 42, 43, 44, 45];

function buildScx1(strings, nodeCount, rng) {
  const fullStrings = ['', ...strings];
  const idOf = (s) => {
    const idx = fullStrings.indexOf(s);
    return idx >= 0 ? idx : 0;
  };
  const prefixId = idOf('url("https://example.test/a.png"), ');
  const { bytes, poolBytes } = buildPoolBlob(strings, SCX_HEADER_BYTES, 'SCX1');
  const out = new Uint8Array(SCX_HEADER_BYTES + Math.ceil(poolBytes / 4) * 4 + nodeCount * SCX_ROW_BYTES);
  out.set(bytes, 0);
  const view = new DataView(out.buffer);
  view.setUint32(4, 1, true);
  view.setUint32(8, nodeCount, true);
  view.setUint32(12, strings.length, true);
  view.setUint32(16, poolBytes, true);
  view.setUint32(20, 0, true);
  const rowsOffset = SCX_HEADER_BYTES + Math.ceil(poolBytes / 4) * 4;
  const maxId = strings.length;
  const pickId = () => (maxId === 0 ? 0 : 1 + Math.floor(rng() * maxId));
  for (let i = 0; i < nodeCount; i += 1) {
    const base = rowsOffset + i * SCX_ROW_BYTES;
    const w = (k) => base + k * 4;
    view.setUint32(w(0), i & 0x7f, true);
    view.setUint32(w(1), 1 + (i % 10), true);
    view.setUint32(w(2), i % 3 === 0 && prefixId !== 0 ? prefixId : 0, true);
    view.setUint32(w(3), i % 3, true);
    view.setUint32(w(4), i % 6, true);
    view.setUint32(w(5), i % 3, true);
    for (let c = 0; c < 4; c += 1) view.setUint32(w(9 + c), (i * 37 + c * 53) & 0xff, true);
    view.setUint32(w(13), i % 2, true);
    view.setUint32(w(14), i % 3, true);
    view.setUint32(w(20), i % 2, true);
    view.setUint32(w(24), i % 4, true);
    view.setUint32(w(29), i % 2, true);
    view.setUint32(w(19), pickId(), true);
    view.setUint32(w(23), pickId(), true);
    view.setUint32(w(27), pickId(), true);
    view.setUint32(w(31), pickId(), true);
    for (let m = 0; m < 10; m += 1) view.setUint32(w(32 + m), pickId(), true);
    for (const slot of F32_SLOTS) view.setFloat32(w(slot), (i + slot) * 0.5 - 3.25, true);
  }
  return out;
}

function buildScr1(strings, entryCount, rng) {
  const fullStrings = ['', ...strings];
  const nameIds = [];
  strings.forEach((s, idx) => {
    if (s.startsWith('--') && s.length >= 3) nameIds.push(idx + 1);
  });
  if (nameIds.length === 0) nameIds.push(1);
  const poolOffset = 20 + entryCount * 20;
  const { bytes, poolBytes } = buildPoolBlob(strings, poolOffset, 'SCR1');
  const view = new DataView(bytes.buffer);
  view.setUint32(4, 1, true);
  view.setUint32(8, entryCount, true);
  view.setUint32(12, strings.length, true);
  view.setUint32(16, poolBytes, true);
  for (let i = 0; i < entryCount; i += 1) {
    const base = 20 + i * 20;
    view.setUint32(base, Math.floor(i / 2), true);
    view.setUint32(base + 4, nameIds[Math.floor(rng() * nameIds.length)], true);
    view.setUint32(base + 8, fullStrings.length > 1 ? Math.floor(rng() * fullStrings.length) : 0, true);
    view.setUint32(base + 12, 0, true);
    view.setUint32(base + 16, 0, true);
  }
  return bytes;
}

function buildSst1(pools, withGridLineNames) {
  const chunks = [];
  const header = new Uint8Array(12 + 12 * 4 + 4);
  header.set([0x53, 0x53, 0x54, 0x31], 0);
  const hview = new DataView(header.buffer);
  hview.setUint32(4, 2, true);
  hview.setUint32(8, 12, true);
  hview.setUint32(12 + 12 * 4, withGridLineNames ? 5 : 4, true);
  chunks.push(header);
  const poolList = withGridLineNames ? pools : pools.slice(0, 4);
  for (const pool of poolList) {
    const head = new Uint8Array(4);
    new DataView(head.buffer).setUint32(0, pool.length, true);
    chunks.push(head);
    for (const s of pool) {
      const buf = new Uint8Array(4 + s.length * 2);
      const dv = new DataView(buf.buffer);
      dv.setUint32(0, s.length, true);
      for (let i = 0; i < s.length; i += 1) dv.setUint16(4 + i * 2, s.charCodeAt(i), true);
      chunks.push(buf);
    }
  }
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function captureError(fn) {
  try {
    const value = fn();
    return { ok: true, value };
  } catch (err) {
    return {
      ok: false,
      name: err && err.name,
      code: err && err.code,
      message: err && err.message,
      status: err && err.status,
      details: err && err.details,
      ownKeys: err ? Object.getOwnPropertyNames(err).filter((k) => k !== 'stack') : [],
    };
  }
}

function assertSameOutcome(currentFn, baselineFn, label = '') {
  const expected = captureError(baselineFn);
  const actual = captureError(currentFn);
  if (expected.ok) {
    assert.equal(actual.ok, true, `${label} expected success, got error ${JSON.stringify(actual)}`);
    assert.deepStrictEqual(actual.value, expected.value, `${label} value mismatch`);
  } else {
    assert.equal(actual.ok, false, `${label} expected error ${expected.message}, got success`);
    assert.equal(actual.code, expected.code, `${label} error code mismatch`);
    assert.equal(actual.message, expected.message, `${label} error message mismatch`);
    assert.equal(actual.name, expected.name, `${label} error name mismatch`);
    assert.equal(actual.status, expected.status, `${label} error status mismatch`);
    assert.deepStrictEqual(actual.details, expected.details, `${label} error details mismatch`);
    assert.deepStrictEqual(actual.ownKeys, expected.ownKeys, `${label} error own keys mismatch`);
  }
}

function withOffsetView(bytes, offset) {
  const backing = new Uint8Array(bytes.length + offset + 13);
  backing.fill(0xa5);
  backing.set(bytes, offset);
  return new Uint8Array(backing.buffer, offset, bytes.length);
}

test('module export surface and internal hook inventory match baseline', () => {
  const { __optHooks: cHooks, __variantTag: cTag, ...cExports } = currentMod;
  const { __optHooks: bHooks, __variantTag: bTag, ...bExports } = baselineMod;
  void cHooks; void bHooks; void cTag; void bTag;
  assert.deepStrictEqual(Object.keys(cExports).sort(), Object.keys(bExports).sort());
  assert.deepStrictEqual(Object.keys(currentNamespace).sort(), Object.keys(bExports).sort());
  assert.deepStrictEqual(Object.keys(currentHooks).sort(), Object.keys(baselineHooks).sort());
});

test('SCX1 string pools decode identically to baseline across ASCII/CJK/emoji/mixed lengths 0..5000', () => {
  const rng = makeRng(0x5c1a2026);
  const modes = ['ascii', 'cn', 'emoji', 'mixed'];
  const cases = [];

  const boundaryPool = [];
  for (const len of BOUNDARY_LENGTHS) {
    for (const mode of modes) boundaryPool.push(randomString(rng, len, mode));
  }
  boundaryPool.push('', '', '', 'url("https://example.test/a.png"), ');
  cases.push({ strings: boundaryPool, nodeCount: 6 });

  cases.push({ strings: [], nodeCount: 0 });
  cases.push({ strings: [], nodeCount: 4 });
  cases.push({ strings: [''], nodeCount: 2 });
  cases.push({ strings: ['a'.repeat(20000), '中文🎉'.repeat(3000), '\0\0\0ascii-with-nul'], nodeCount: 3 });

  for (const len of [255, 256, 1022, 1023, 1024, 1025, 4095, 4096]) {
    for (const cp of [0x7f, 0x80, 0x7ff, 0x800, 0xd7ff, 0xe000, 0x10000, 0x10ffff]) {
      const ch = String.fromCodePoint(cp);
      cases.push({
        strings: [
          'a'.repeat(len - 1) + ch,
          '中'.repeat(len - 1) + ch,
          ch + 'b'.repeat(len - 1),
          'a'.repeat(len - 2) + ch + 'c',
        ],
        nodeCount: 2,
      });
    }
  }

  for (let iter = 0; iter < 24; iter += 1) {
    const count = iter === 0 ? 0 : 1 + Math.floor(rng() * 48);
    const strings = [];
    for (let i = 0; i < count; i += 1) {
      const mode = modes[Math.floor(rng() * modes.length)];
      const len = rng() < 0.35
        ? BOUNDARY_LENGTHS[Math.floor(rng() * BOUNDARY_LENGTHS.length)]
        : Math.floor(rng() * 5001);
      strings.push(randomString(rng, len, mode));
    }
    strings.push('url("https://example.test/a.png"), ');
    cases.push({ strings, nodeCount: Math.floor(rng() * 10) });
  }

  for (let ci = 0; ci < cases.length; ci += 1) {
    const { strings, nodeCount } = cases[ci];
    const bytes = buildScx1(strings, nodeCount, rng);
    assertSameOutcome(
      () => currentHooks.decodeStyleExtrasTableUncached(bytes),
      () => baselineHooks.decodeStyleExtrasTableUncached(bytes),
      `scx1-uncached-case-${ci}`,
    );
    assertSameOutcome(
      () => currentMod.decodeStyleExtrasTable(withOffsetView(bytes, ci % 4)),
      () => baselineMod.decodeStyleExtrasTable(withOffsetView(bytes, ci % 4)),
      `scx1-public-case-${ci}`,
    );
    const decoded = currentHooks.decodeStyleExtrasTableUncached(withOffsetView(bytes, 1 + (ci % 5)));
    assert.deepStrictEqual(decoded.strings, ['', ...strings], `scx1 exact strings case ${ci}`);
    assert.equal(decoded.rowsOffset, SCX_HEADER_BYTES + Math.ceil(decoded.poolBytes / 4) * 4);
  }
});

test('SCR1 string pools decode identically to baseline and poolEnd/offset rules hold', () => {
  const rng = makeRng(0x5c12c012);
  for (let iter = 0; iter < 20; iter += 1) {
    const strings = [`--属性-${iter}`, '--brand-color', '--x'];
    const count = 1 + Math.floor(rng() * 30);
    const modes = ['ascii', 'cn', 'emoji', 'mixed'];
    for (let i = 0; i < count; i += 1) {
      const len = rng() < 0.4
        ? BOUNDARY_LENGTHS[Math.floor(rng() * BOUNDARY_LENGTHS.length)]
        : Math.floor(rng() * 5001);
      strings.push(randomString(rng, len, modes[Math.floor(rng() * modes.length)]));
    }
    const entryCount = Math.floor(rng() * 12);
    const bytes = buildScr1(strings, entryCount, rng);
    assertSameOutcome(
      () => currentHooks.decodeStyleCustomPropsTableUncached(bytes),
      () => baselineHooks.decodeStyleCustomPropsTableUncached(bytes),
      `scr1-uncached-${iter}`,
    );
    assertSameOutcome(
      () => currentMod.decodeStyleCustomPropsTable(withOffsetView(bytes, iter % 3), undefined),
      () => baselineMod.decodeStyleCustomPropsTable(withOffsetView(bytes, iter % 3), undefined),
      `scr1-public-${iter}`,
    );
    assertSameOutcome(
      () => currentMod.decodeStyleCustomPropsTable(withOffsetView(bytes, iter % 3), entryCount + 5),
      () => baselineMod.decodeStyleCustomPropsTable(withOffsetView(bytes, iter % 3), entryCount + 5),
      `scr1-public-n-${iter}`,
    );
  }
});

test('decodeScxPool and decodeScxUtf8 direct parity on random pools and boundary offsets', () => {
  const rng = makeRng(0xdec0de01);
  for (let iter = 0; iter < 40; iter += 1) {
    const strings = [];
    for (let i = 0, n = Math.floor(rng() * 20); i < n; i += 1) {
      strings.push(randomString(rng, Math.floor(rng() * 5001), ['ascii', 'cn', 'emoji', 'mixed'][i % 4]));
    }
    const startPad = 7 + (iter % 5);
    const { bytes, poolBytes } = buildPoolBlob(strings, startPad, 'XX');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const label = iter % 2 === 0 ? 'SCX1' : 'SCR1';
    const factory = label === 'SCX1' ? currentHooks.scx1Error : currentHooks.scr1Error;
    const bFactory = label === 'SCX1' ? baselineHooks.scx1Error : baselineHooks.scr1Error;
    assertSameOutcome(
      () => currentHooks.decodeScxPool(bytes, view, startPad, strings.length, poolBytes, factory, label),
      () => baselineHooks.decodeScxPool(bytes, view, startPad, strings.length, poolBytes, bFactory, label),
      `direct-pool-${iter}`,
    );
  }

  const errorCases = [
    [0x80], [0xbf], [0xc0, 0x80], [0xc1, 0xbf], [0xf5, 0x80, 0x80, 0x80], [0xff],
    [0xc2], [0xe4], [0xe4, 0xb8], [0xf0], [0xf0, 0x9f], [0xf0, 0x9f, 0x8e],
    [0xc2, 0x7f], [0xc2, 0xc0], [0xe4, 0x41, 0x80], [0xf0, 0x9f, 0x41, 0x80],
    [0xe0, 0x80, 0x80], [0xe0, 0x9f, 0xbf], [0xf0, 0x80, 0x80, 0x80], [0xf0, 0x8f, 0xbf, 0xbf],
    [0xed, 0xa0, 0x80], [0xed, 0xbf, 0xbf], [0xf4, 0x90, 0x80, 0x80],
    [0xef, 0xbb, 0xbf], [0x00], [0x7f], [0x7f, 0xc2, 0x80], [0x7f, 0xdf, 0xbf], [0xee, 0x80, 0x80], [0xed, 0x9f, 0xbf], [0xee, 0x80, 0x80],
  ];
  for (let offset = 0; offset <= 1025; offset += 51) {
    for (const seq of errorCases) {
      const prefix = Buffer.from('x'.repeat(offset), 'utf8');
      const suffix = Buffer.from('中文🎉tail', 'utf8');
      const bytes = new Uint8Array(prefix.length + seq.length + suffix.length + 10);
      bytes.set(prefix, 5);
      bytes.set(seq, 5 + prefix.length);
      bytes.set(suffix, 5 + prefix.length + seq.length);
      const start = 5;
      const length = prefix.length + seq.length + suffix.length;
      assertSameOutcome(
        () => currentHooks.decodeScxUtf8(bytes, start, length, currentHooks.scx1Error),
        () => baselineHooks.decodeScxUtf8(bytes, start, length, baselineHooks.scx1Error),
        `utf8-err-at-${offset}-${seq.join(',')}`,
      );
    }
  }
});

test('SCX1/SCR1 corruption, header, padding and truncation errors match baseline exactly', () => {
  const rng = makeRng(0xbadc0ffe);
  const strings = [
    'url("https://example.test/a.png"), ',
    '--ok-name',
    'hello world',
    '中文测试字符串🎉🚀'.repeat(40),
    'ascii-' + 'z'.repeat(1030),
    '',
    '短串',
  ];
  const scx = buildScx1(strings, 4, rng);
  const scr = buildScr1(strings, 5, rng);

  const scxMutations = [];
  const pushScx = (name, fn) => {
    const copy = new Uint8Array(scx);
    fn(copy, new DataView(copy.buffer));
    scxMutations.push({ name, bytes: copy });
  };
  pushScx('magic-ascii', (b) => { b[0] = 0x42; b[1] = 0x41; b[2] = 0x44; b[3] = 0x21; });
  pushScx('magic-binary', (b) => { b[0] = 0; b[1] = 0xff; b[2] = 0x80; b[3] = 0x22; });
  pushScx('version-0', (b, v) => v.setUint32(4, 0, true));
  pushScx('version-2', (b, v) => v.setUint32(4, 2, true));
  pushScx('version-max', (b, v) => v.setUint32(4, 0xffffffff, true));
  pushScx('header-flags-1', (b, v) => v.setUint32(20, 1, true));
  pushScx('header-flags-high', (b, v) => v.setUint32(20, 0x80000000, true));
  pushScx('string-count-too-big', (b, v) => v.setUint32(12, 0x100000, true));
  pushScx('string-count-one-too-many', (b, v) => v.setUint32(12, v.getUint32(12, true) + 1, true));
  pushScx('pool-bytes-huge', (b, v) => v.setUint32(16, 0xfffffff0, true));
  pushScx('pool-bytes-plus-4', (b, v) => v.setUint32(16, v.getUint32(16, true) + 4, true));
  pushScx('entry-len-overflow', (b, v) => v.setUint32(24, 0xfffffffe, true));
  pushScx('utf8-bad-lead', (b) => { b[28] = 0xff; });
  pushScx('utf8-bad-cont', (b) => { b[24 + 4] = 0x30; b[28] = 0xe4; b[29] = 0x28; });
  pushScx('row-cursor-id-oob', (b, v) => v.setUint32(v.getUint32(16, true) ? SCX_HEADER_BYTES + Math.ceil(v.getUint32(16, true) / 4) * 4 : 24, 8 + v.getUint32(12, true), true));
  pushScx('row-unknown-flags', (b, v) => {
    const base = SCX_HEADER_BYTES + Math.ceil(v.getUint32(16, true) / 4) * 4;
    v.setUint32(base, 0x80, true);
  });
  pushScx('row-bad-enum', (b, v) => {
    const base = SCX_HEADER_BYTES + Math.ceil(v.getUint32(16, true) / 4) * 4;
    v.setUint32(base + 4, 99, true);
  });
  pushScx('row-nonfinite-f32', (b, v) => {
    const base = SCX_HEADER_BYTES + Math.ceil(v.getUint32(16, true) / 4) * 4;
    v.setFloat32(base + 24, Number.NaN, true);
  });

  const padPoolStrings = ['abcde'];
  const padded = buildScx1(padPoolStrings, 1, rng);
  const paddedPoolBytes = new DataView(padded.buffer).getUint32(16, true);
  const padStart = SCX_HEADER_BYTES + paddedPoolBytes;
  const padEnd = SCX_HEADER_BYTES + Math.ceil(paddedPoolBytes / 4) * 4;
  assert.ok(padEnd > padStart);
  for (let p = padStart; p < padEnd; p += 1) {
    const copy = new Uint8Array(padded);
    copy[p] = p === padStart ? 1 : 0x80;
    scxMutations.push({ name: `nonzero-pool-padding-${p}`, bytes: copy });
  }

  const scxCandidates = [...scxMutations.map((m) => ({ label: m.name, bytes: m.bytes }))];
  for (const len of [0, 1, 3, 4, 5, 12, 20, 23, 24, 25, 28, 100, scx.length - 1, scx.length - 4, scx.length - SCX_ROW_BYTES]) {
    if (len >= 0 && len < scx.length) scxCandidates.push({ label: `trunc-len-${len}`, bytes: scx.slice(0, len) });
  }
  for (const cut of [SCX_HEADER_BYTES + 1, SCX_HEADER_BYTES + 3, padStart - 1, padStart, padStart + 1]) {
    const cutBlob = scx.slice(0, cut);
    scxCandidates.push({ label: `trunc-pool-at-${cut}`, bytes: cutBlob });
  }

  for (const { label, bytes } of scxCandidates) {
    for (const off of [0, 1, 4]) {
      const viewBytes = withOffsetView(bytes, off);
      assertSameOutcome(
        () => currentHooks.decodeStyleExtrasTableUncached(viewBytes),
        () => baselineHooks.decodeStyleExtrasTableUncached(viewBytes),
        `scx-corrupt-${label}-off${off}`,
      );
      assertSameOutcome(
        () => currentMod.decodeStyleExtrasTable(withOffsetView(bytes, off)),
        () => baselineMod.decodeStyleExtrasTable(withOffsetView(bytes, off)),
        `scx-corrupt-public-${label}-off${off}`,
      );
    }
  }

  const scrMutations = [];
  const pushScr = (name, fn) => {
    const copy = new Uint8Array(scr);
    fn(copy, new DataView(copy.buffer));
    scrMutations.push({ name, bytes: copy });
  };
  pushScr('magic', (b) => { b[0] = 0x58; });
  pushScr('version', (b, v) => v.setUint32(4, 3, true));
  pushScr('truncated-total', (b, v) => v.setUint32(16, v.getUint32(16, true) - 1, true));
  pushScr('pool-len-mismatch', (b, v) => v.setUint32(12, 0, true));
  pushScr('entry-flags', (b, v) => v.setUint32(20 + 12, 1, true));
  pushScr('name-id-zero', (b, v) => v.setUint32(20 + 4, 0, true));
  pushScr('name-id-oob', (b, v) => v.setUint32(20 + 4, v.getUint32(12, true) + 5, true));
  pushScr('value-id-oob', (b, v) => v.setUint32(20 + 8, v.getUint32(12, true) + 5, true));
  for (const { name, bytes } of scrMutations) {
    assertSameOutcome(
      () => currentHooks.decodeStyleCustomPropsTableUncached(bytes),
      () => baselineHooks.decodeStyleCustomPropsTableUncached(bytes),
      `scr-corrupt-${name}`,
    );
    assertSameOutcome(
      () => currentMod.decodeStyleCustomPropsTable(bytes),
      () => baselineMod.decodeStyleCustomPropsTable(bytes),
      `scr-corrupt-public-${name}`,
    );
  }
  for (const len of [0, 5, 19, 20, 21, 39, 40, 41, scr.length - 1, scr.length - 3]) {
    if (len >= 0 && len < scr.length) {
      const part = scr.slice(0, len);
      assertSameOutcome(
        () => currentMod.decodeStyleCustomPropsTable(part),
        () => baselineMod.decodeStyleCustomPropsTable(part),
        `scr-trunc-${len}`,
      );
    }
  }
});

test('SST1 string pool decode parity for UTF-16 pools including lone surrogates and chunk boundaries', () => {
  const rng = makeRng(0x557711);
  for (const withGrid of [false, true]) {
    const pool = [];
    for (const len of BOUNDARY_LENGTHS) {
      pool.push(randomString(rng, len, 'ascii'));
      pool.push(randomString(rng, len, 'mixed'));
    }
    pool.push('', '\uD800', '\uDC00', 'lone:\uDFFF:tail', '\uD800\uDC00', '中文🎉'.repeat(1300));
    const pools = [pool, pool.slice(0, 7), pool.slice(7, 15), pool.slice(0, 3)];
    const bytes = buildSst1(pools, withGrid);
    assertSameOutcome(
      () => currentHooks.decodeSst1SideTablesUncached(bytes),
      () => baselineHooks.decodeSst1SideTablesUncached(bytes),
      `sst1-uncached-grid-${withGrid}`,
    );
    assertSameOutcome(
      () => currentMod.decodeSideTables(withOffsetView(bytes, 1)),
      () => baselineMod.decodeSideTables(withOffsetView(bytes, 1)),
      `sst1-public-grid-${withGrid}`,
    );
  }

  const base = buildSst1([['abc', '中文🎉'], ['def'], [], []], false);
  const sstCorruptions = [];
  for (const len of [0, 2, 4, 8, 11, 12, 16, 59, 60, 61, 64, 65, base.length - 1]) {
    if (len < base.length) sstCorruptions.push({ label: `trunc-${len}`, bytes: base.slice(0, len) });
  }
  const badMagic = new Uint8Array(base);
  badMagic[1] = 0x58;
  sstCorruptions.push({ label: 'bad-magic', bytes: badMagic });
  const badVer = new Uint8Array(base);
  new DataView(badVer.buffer).setUint32(4, 1, true);
  sstCorruptions.push({ label: 'bad-version-1', bytes: badVer });
  const badCount = new Uint8Array(base);
  new DataView(badCount.buffer).setUint32(8, 11, true);
  sstCorruptions.push({ label: 'bad-table-count', bytes: badCount });
  const trailing = new Uint8Array(base.length + 1);
  trailing.set(base);
  sstCorruptions.push({ label: 'trailing-byte', bytes: trailing });
  for (const { label, bytes } of sstCorruptions) {
    assertSameOutcome(
      () => currentMod.decodeSideTables(withOffsetView(bytes, 2)),
      () => baselineMod.decodeSideTables(withOffsetView(bytes, 2)),
      `sst-corrupt-${label}`,
    );
  }
});
