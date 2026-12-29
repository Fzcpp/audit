// M77: platform-shim hot-path optimizations (behavior-preserving).
// Covers three behavior-identical optimizations in src/platform/wx/wx-env.mjs:
//  1. getFileSystemManager() returns one cached manager object (was ~26
//     closures rebuilt per call).
//  2. stringToBytes/bytesToString reworked (LUT base64 decode, ASCII fast
//     path, direct writes, chunked decode) — same bytes in/out.
//  3. measureText counts spaces without split() allocation.
//  4. Storage: getStorage clones stored JSON directly (was a full
//     stringify+parse round-trip); getStorageInfoSync currentSize is
//     maintained incrementally (was a full rescan + UTF-8 re-encode re-encode
//     per call). Node-only bench evidence at M77 time (rough, local):
//     getFileSystemManager ~488->~90ns/op, getStorageInfoSync ~39us->~2.7us/op,
//     getStorageSync obj ~800->~220ns/op. Evidence layer: L1-static,
//     pure Node; no contracts changed.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createWxEnv, WxShimError } from '../../src/platform/wx/wx-env.mjs';

function makeEnv(extra = {}) {
  return createWxEnv({
    systemInfo: { windowWidth: 390, windowHeight: 844 },
    files: { 'notes.txt': 'hello shim' },
    ...extra,
  });
}

// ---------------------------------------------------------------------------
// 1. Cached FS manager identity + shared state across handles
// ---------------------------------------------------------------------------

test('M77: getFileSystemManager returns one cached manager; handles share state', () => {
  const { wx } = makeEnv();
  const a = wx.getFileSystemManager();
  const b = wx.getFileSystemManager();
  assert.equal(a, b, 'same cached manager object on every call');

  // State lives on the env's ShimFileSystem, so a write through one handle
  // is visible through another (and through wx.env-level queries).
  a.writeFileSync('shared.txt', 'via A');
  assert.equal(b.readFileSync('shared.txt', 'utf8'), 'via A');
  assert.equal(wx.getFileSystemManager().readFileSync('shared.txt', 'utf8'), 'via A');
  b.unlinkSync('shared.txt');
  assert.throws(() => a.readFileSync('shared.txt'), /no such file/);

  // Per-env isolation preserved: a second env's manager is a different
  // object over different state.
  const env2 = createWxEnv({ files: { 'only2.txt': 'x' } });
  const other = env2.wx.getFileSystemManager();
  assert.notEqual(other, a);
  assert.equal(other.readFileSync('only2.txt', 'utf8'), 'x');
  assert.throws(() => other.readFileSync('notes.txt'), /no such file/);
});

test('M77: env.fs.getFileSystemManager() and wx.getFileSystemManager() agree', () => {
  const { wx, fs } = makeEnv();
  const viaWx = wx.getFileSystemManager();
  const viaFs = fs.getFileSystemManager();
  assert.equal(viaWx, viaFs);
  viaFs.writeFileSync('cross.txt', 'ok');
  assert.equal(viaWx.readFileSync('cross.txt', 'utf8'), 'ok');
});

// ---------------------------------------------------------------------------
// 2. String<->bytes codec parity (utf8 + base64), both directions
// ---------------------------------------------------------------------------

// Reference implementations copied from the pre-M77 semantics (independent
// oracle): stringToBytes/bytesToString are not exported, so parity is
// exercised through the public FS read/write surface with encodings.
function oldStringToBytes(s, encoding) {
  const enc = encoding === 'base64' ? 'base64' : 'utf8';
  if (enc === 'base64') {
    const clean = String(s).replace(/\s+/g, '');
    const lut = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const out = [];
    let val = 0; let bits = 0;
    for (let i = 0; i < clean.length; i += 1) {
      const ch = clean[i];
      if (ch === '=') break;
      const idx = lut.indexOf(ch);
      if (idx < 0) continue;
      val = (val << 6) | idx; bits += 6;
      if (bits >= 8) { bits -= 8; out.push((val >> bits) & 0xff); }
    }
    return Uint8Array.from(out);
  }
  const out = [];
  for (const ch of String(s)) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) { out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63)); }
    else if (cp < 0x10000) { out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63)); }
    else { out.push(0xf0 | (cp >> 12), 0x80 | ((cp >> 10) & 63), 0x80 | ((cp >> 4) & 63), 0x80 | (cp & 63)); }
  }
  return Uint8Array.from(out);
}

function oldBytesToString(bytes, encoding) {
  const enc = encoding === 'base64' ? 'base64' : 'utf8';
  if (enc === 'base64') {
    const lut = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i]; const b = i + 1 < bytes.length ? bytes[i + 1] : 0; const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
      out += lut[a >> 2];
      out += lut[((a & 3) << 4) | (b >> 4)];
      out += i + 1 < bytes.length ? lut[((b & 15) << 2) | (c >> 2)] : '=';
      out += i + 2 < bytes.length ? lut[(c & 15) | (a & 3)] : '=';
    }
    return out;
  }
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    if (b < 0x80) { out += String.fromCharCode(b); i += 1; }
    else if ((b & 0xe0) === 0xc0 && i + 1 < bytes.length) {
      out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i + 1] & 63)); i += 2;
    } else if ((b & 0xf0) === 0xe0 && i + 2 < bytes.length) {
      out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[i + 1] & 63) << 6) | (bytes[i + 2] & 63)); i += 3;
    } else if ((b & 0xf8) === 0xf0 && i + 3 < bytes.length) {
      const cp = ((b & 0x07) << 18) | ((bytes[i + 1] & 63) << 12) | ((bytes[i + 2] & 63) << 6) | (bytes[i + 3] & 63);
      out += String.fromCodePoint(cp); i += 4;
    } else { out += '�'; i += 1; }
  }
  return out;
}

const CODEC_CASES = [
  '',
  'a',
  'hello world, plain ASCII text for the shim FS!',
  'é',                        // 2-byte UTF-8
  'ÿ',                        // 2-byte (0xFF)
  '€',                        // 3-byte UTF-8
  '你好世界',                    // CJK 3-byte
  '😀',                        // 4-byte / surrogate pair
  'mix aé€你😀z',               // mixed widths
  'line\nbreak\ttab\r\n',
  '\uD800',                   // lone high surrogate
  '\uDC00',                   // lone low surrogate
  'Ā',                        // U+0100 boundary
  '߿',                        // U+07FF boundary
  'ࠀ',                        // U+0800 boundary
  '￿',                        // U+FFFF boundary
  '\u{10000}',                // first supplementary code point
  '\u{10FFFF}',               // max code point
  'x'.repeat(9000),           // > 8192 chunk boundary (decode)
  'é'.repeat(5000),           // multi-byte across the chunk boundary
  '😀'.repeat(5000),           // surrogate pairs across the chunk boundary
];

test('M77: utf8 encode parity (write string -> read bytes) vs pre-M77 oracle', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  for (const s of CODEC_CASES) {
    fsm.writeFileSync('probe.bin', s, 'utf8');
    const got = fsm.readFileSync('probe.bin');
    assert.deepEqual([...got], [...oldStringToBytes(s, 'utf8')], `encode ${JSON.stringify(s.slice(0, 24))} len=${s.length}`);
  }
});

test('M77: utf8 decode parity (write bytes -> read string) vs pre-M77 oracle', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  const byteCases = [
    ...CODEC_CASES.map((s) => oldStringToBytes(s, 'utf8')),
    new Uint8Array([0xff]),                       // invalid lead -> U+FFFD
    new Uint8Array([0x80]),                       // lone continuation -> U+FFFD
    new Uint8Array([0xc3]),                       // truncated 2-byte -> U+FFFD
    new Uint8Array([0xe2, 0x82]),                 // truncated 3-byte -> single U+FFFD
    new Uint8Array([0xf0, 0x9f, 0x98]),           // truncated 4-byte -> U+FFFD
    new Uint8Array([0xf8, 0x88, 0x80, 0x80, 0x80]), // 5-byte lead arm
    new Uint8Array([0x61, 0xff, 0x62]),           // ASCII / invalid / ASCII
    new Uint8Array([0x00, 0x01, 0x7f]),           // control bytes incl. NUL
    new Uint8Array(0),
  ];
  for (const bytes of byteCases) {
    fsm.writeFileSync('probe.bin', bytes);
    const got = fsm.readFileSync('probe.bin', 'utf8');
    assert.equal(got, oldBytesToString(bytes, 'utf8'), `decode [${[...bytes.slice(0, 8)].join(',')}] len=${bytes.length}`);
  }
});

test('M77: base64 encode/decode parity, incl. whitespace/unknown chars and padding', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  // decode: string -> bytes via writeFileSync(..., 'base64')
  const decodeCases = [
    '', 'YQ==', 'YWI=', 'YWJj', 'aGVsbG8=', 'aGVs bG8=', 'aGVs\nbG8=',
    'aGVsbG8', '####', 'aGVsbG8===junk-after-pad', 'éé',
    'QUJDREVGR0hJSg==', 'x'.repeat(100) + '==',
  ];
  for (const s of decodeCases) {
    fsm.writeFileSync('probe.bin', s, 'base64');
    const got = fsm.readFileSync('probe.bin');
    assert.deepEqual([...got], [...oldStringToBytes(s, 'base64')], `b64 decode ${JSON.stringify(s.slice(0, 24))}`);
  }
  // encode: bytes -> string via readFileSync(..., 'base64')
  const encodeCases = [
    new Uint8Array(0), new Uint8Array([0x61]), new Uint8Array([0x61, 0x62]),
    new Uint8Array([0x61, 0x62, 0x63]), new Uint8Array([0, 1, 2, 250, 251, 252, 253]),
    new Uint8Array(300).map((_, i) => (i * 37) & 0xff),
  ];
  for (const bytes of encodeCases) {
    fsm.writeFileSync('probe.bin', bytes);
    const got = fsm.readFileSync('probe.bin', 'base64');
    assert.equal(got, oldBytesToString(bytes, 'base64'), `b64 encode len=${bytes.length}`);
  }
});

test('M77: codec round-trips through one env and async surfaces agree', () => {
  const { wx } = makeEnv();
  const fsm = wx.getFileSystemManager();
  // BMP + ASCII round-trip exactly. Supplementary-plane (4-byte) encode is
  // byte-identical to the pre-M77 oracle (pinned above) but does NOT decode
  // back to the source string under the pre-existing lenient decoder arm:
  // the stored lead byte 0xFF (cp>>12 truncated to u8) falls to U+FFFD per
  // continuation byte. That asymmetry predates M77 (verified against the
  // base tree) and is preserved deliberately; absence of a round-trip
  // assertion for 😀 here is intentional, parity is asserted instead.
  const s = 'round-trip: ascii, é€, 你好';
  fsm.writeFileSync('rt.txt', s, 'utf8');
  assert.equal(fsm.readFileSync('rt.txt', 'utf8'), s);
  let asyncText = null;
  fsm.readFile({ filePath: 'rt.txt', encoding: 'utf8', success: (r) => { asyncText = r.data; } });
  assert.equal(asyncText, s);
  // 4-byte parity: stored bytes match the old encoder; decoded text matches
  // the old lenient decoder (U+FFFD per stray continuation-shaped byte).
  fsm.writeFileSync('rt4.bin', '😀', 'utf8');
  assert.deepEqual([...fsm.readFileSync('rt4.bin')], [...oldStringToBytes('😀', 'utf8')]);
  assert.equal(fsm.readFileSync('rt4.bin', 'utf8'), oldBytesToString(oldStringToBytes('😀', 'utf8'), 'utf8'));
});

// ---------------------------------------------------------------------------
// 3. measureText space counting parity
// ---------------------------------------------------------------------------

test('M77: measureText space counting matches split-based oracle exactly', () => {
  const { wx } = makeEnv();
  const ctx = wx.createOffscreenCanvas({ width: 100, height: 100 }).getContext('2d');
  const oracle = (s, fontSize, ls, ws) => {
    let w = s.length * fontSize * 0.6;
    if (s.length > 0) w += ls * s.length + ws * (s.split(' ').length - 1);
    return w;
  };
  const texts = ['', ' ', '  ', 'a b', 'a  b', ' a ', 'a\tb', 'a\nb', 'no-spaces-here', 'trailing ', ' leading', 'a b c d e', 'é é'];
  for (const [ls, ws] of [[0, 0], [5, 10], [2.5, -3]]) {
    ctx.letterSpacing = `${ls}px`;
    ctx.wordSpacing = `${ws}px`;
    for (const s of texts) {
      assert.equal(ctx.measureText(s).width, oracle(s, ctx.fontSize, ls, ws),
        `measureText ${JSON.stringify(s)} ls=${ls} ws=${ws}`);
    }
  }
  // null/undefined coerce to '' (existing contract, pinned).
  assert.equal(ctx.measureText(null).width, 0);
  assert.equal(ctx.measureText(undefined).width, 0);
});

// ---------------------------------------------------------------------------
// 4. Storage: direct-clone get + incremental currentSize parity
// ---------------------------------------------------------------------------

test('M77: storage get returns a detached copy (mutation of result cannot pollute store)', () => {
  const { wx } = makeEnv();
  const value = { nested: { arr: [1, 2, { x: 'y' }] }, s: 'text' };
  wx.setStorageSync('k', value);
  value.nested.arr[2].x = 'mutated-input';
  const got = wx.getStorageSync('k');
  assert.equal(got.nested.arr[2].x, 'y', 'set detached the input');
  got.nested.arr[2].x = 'mutated-output';
  got.nested.arr.push(99);
  const again = wx.getStorageSync('k');
  assert.equal(again.nested.arr[2].x, 'y', 'get detached from the store');
  assert.equal(again.nested.arr.length, 3);
  // async get agrees
  let asyncData;
  wx.getStorage({ key: 'k', success: (r) => { asyncData = r.data; } });
  assert.deepEqual(asyncData, again);
});

test('M77 R1: storage get preserves own __proto__/constructor keys (JSON round-trip parity, no prototype mutation)', () => {
  const { wx } = makeEnv();
  // Payloads must be built via JSON.parse so `__proto__` lands as an OWN
  // data property (that is how the store can legitimately hold it, via the
  // unchanged JSON-round-trip set path). The pre-fix cloneJsonValue did a
  // plain `out[k] = v` on `{}`: for `__proto__` that hits the
  // Object.prototype setter — the entry silently vanishes and the clone's
  // prototype is replaced by the payload value (top-level / nested / null).
  const payloadJson = [
    '{"__proto__":{"polluted":"yes-m77"},"a":1}',
    '{"x":{"__proto__":{"polluted":"yes-nested"}}}',
    '{"__proto__":null,"b":2}',
    '{"__proto__":[1,2,{"__proto__":"deep"}]}',
    '[{"__proto__":1},{"k":2}]',
    '{"constructor":{"prototype":{"polluted":"ctor"}},"prototype":7}',
    '{"":1,"\\ud800":2,"__proto__":3}',
  ];
  for (const json of payloadJson) {
    const payload = JSON.parse(json);
    const oracle = JSON.parse(JSON.stringify(payload));
    wx.setStorageSync('proto-key', payload);

    const got = wx.getStorageSync('proto-key');
    assert.deepEqual(got, oracle, `get round-trips ${json}`);
    assert.equal(JSON.stringify(got), JSON.stringify(oracle), `stringify round-trips ${json}`);
    assert.equal(
      Object.getPrototypeOf(got),
      Array.isArray(got) ? Array.prototype : Object.prototype,
      `prototype untouched for ${json}`,
    );
    assert.equal({}.polluted, undefined, 'Object.prototype not polluted');
    assert.equal(Object.prototype.polluted, undefined, 'Object.prototype not polluted');

    // Detachment still holds for the hazardous keys: mutating the returned
    // clone (including through its own __proto__ entry) cannot reach the store.
    const top = Array.isArray(got) ? got[0] : got;
    if (top && Object.hasOwn(top, '__proto__') && top.__proto__ !== null && typeof top.__proto__ === 'object') {
      top.__proto__.polluted = 'mutated-clone';
    }
    const again = wx.getStorageSync('proto-key');
    assert.deepEqual(again, oracle, `store detached after clone mutation for ${json}`);
    assert.equal(Object.getPrototypeOf(Array.isArray(again) ? again[0] : again), Object.prototype);

    // async surface shares the same clone path
    let asyncData;
    wx.getStorage({ key: 'proto-key', success: (r) => { asyncData = r.data; } });
    assert.deepEqual(asyncData, oracle, `async get round-trips ${json}`);
    wx.removeStorageSync('proto-key');
  }
  assert.equal(wx.getStorageSync('proto-key'), '');
});

test('M77: storage validation still fails closed before any mutation (no partial entry)', () => {
  const { wx } = makeEnv();
  assert.throws(
    () => wx.setStorageSync('bad', undefined),
    (e) => e instanceof WxShimError && e.code === 'WX_SHIM_INVALID_STORAGE',
  );
  assert.equal(wx.getStorageSync('bad'), '');
  assert.deepEqual(wx.getStorageInfoSync().keys, []);
  assert.equal(wx.getStorageInfoSync().currentSize, 0);
});

// Oracle: the pre-M77 definition — currentSize = ceil(sum of UTF-8 bytes of
// key + JSON.stringify(value)) / 1024), 0 when empty.
function oracleCurrentSizeKiB(entries) {
  let bytes = 0;
  for (const [k, v] of entries) {
    bytes += Buffer.byteLength(k, 'utf8') + Buffer.byteLength(JSON.stringify(v === undefined ? null : v), 'utf8');
  }
  return bytes === 0 ? 0 : Math.ceil(bytes / 1024);
}

test('M77: getStorageInfoSync currentSize matches full-rescan oracle across a mutation script', () => {
  const { wx } = makeEnv();
  const mirror = new Map();
  const check = (label) => {
    const info = wx.getStorageInfoSync();
    const expectKeys = [...mirror.keys()].sort();
    assert.deepEqual(info.keys, expectKeys, `${label}: keys`);
    assert.equal(info.currentSize, oracleCurrentSizeKiB(mirror), `${label}: currentSize`);
  };

  check('empty');
  const sets = [
    ['a', 1], ['b', 'hello'], ['c', { x: [1, 2, 3], u: 'é€' }],
    ['d', null], ['e', true], ['f', 'x'.repeat(3000)], ['g', [1, 'two', { three: 3 }]],
  ];
  for (const [k, v] of sets) { wx.setStorageSync(k, v); mirror.set(k, v); check(`set ${k}`); }
  // overwrite with smaller and larger values
  wx.setStorageSync('f', 'tiny'); mirror.set('f', 'tiny'); check('overwrite f small');
  wx.setStorageSync('a', 'y'.repeat(5000)); mirror.set('a', 'y'.repeat(5000)); check('overwrite a big');
  // remove existing and missing keys
  wx.removeStorageSync('b'); mirror.delete('b'); check('remove b');
  wx.removeStorageSync('missing'); check('remove missing');
  // async surface shares the accounting
  wx.setStorage({ key: 'async1', data: { via: 'async' }, success() {} });
  mirror.set('async1', { via: 'async' }); check('async set');
  wx.removeStorage({ key: 'g', success() {} });
  mirror.delete('g'); check('async remove g');
  // rejected write must not disturb the accounting
  assert.throws(() => wx.setStorageSync('c', () => {}), WxShimError);
  check('after rejected set');
  // clear (sync + async) resets
  wx.clearStorageSync(); mirror.clear(); check('clear sync');
  wx.setStorageSync('post-clear', 42); mirror.set('post-clear', 42); check('set after clear');
  wx.clearStorage({ success() {} }); mirror.clear(); check('clear async');
});

test('M77: getStorageInfo async surface reports the same currentSize', () => {
  const { wx } = makeEnv();
  wx.setStorageSync('k1', 'v1');
  wx.setStorageSync('k2', { big: 'z'.repeat(2100) });
  let payload = null;
  wx.getStorageInfo({ success: (r) => { payload = r; } });
  assert.equal(payload.currentSize, wx.getStorageInfoSync().currentSize);
  assert.deepEqual(payload.keys, wx.getStorageInfoSync().keys);
});

// ---------------------------------------------------------------------------
// 5. Source-shape teeth (deletion of the optimization must turn tests red)
// ---------------------------------------------------------------------------

test('M77: source shape — optimizations present, pre-M77 patterns gone', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../../src/platform/wx/wx-env.mjs', import.meta.url), 'utf8');
  assert.ok(src.includes('B64_LUT'), 'base64 LUT exists');
  assert.equal(src.includes("s.split(' ').length"), false, 'measureText no longer splits');
  assert.equal(src.includes('getStorageSync(key) {\n      assertStorageKey(key, \'getStorageSync\');\n      if (!storageMap.has(key)) return \'\';\n      return cloneStorageValue(storageMap.get(key));'), false, 'storage get no longer round-trips JSON');
  assert.ok(src.includes('storageBytesTotal'), 'incremental storage byte accounting exists');
  assert.ok(src.includes('_manager'), 'cached FS manager field exists');
});
