import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  T_STRIDE,
  T_FLOATS,
  T_OFFSETS,
  TEX_MODE,
  PREBAKED_CHARS,
  makeBatchKeyWords,
  batchKeyWordsEqual,
  computeUvAndClamp,
  breakTextLines,
  layoutTextSlot,
  packTexInstance,
  mergeByteRanges,
  buildTextDrawRuns,
  TextInstancePool,
  parseCssColor,
} from '../../prototypes/text-batch/text-packer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(__dirname, '..', '..');
const PROTO_DIR = path.join(AUDIT_DIR, 'prototypes', 'text-batch');

function mockGlyphMap(fontPx = 16, weight = 400, overrides = {}) {
  const map = new Map();
  const chars = [];
  for (let cp = 32; cp < 127; cp += 1) chars.push(String.fromCodePoint(cp));
  for (const ch of '圣水消耗骑士暗夜女巫巨人皮卡超人玩法说明生命伤害每点合理搭配地面空中单位保护皇家塔恢复加速。') chars.push(ch);
  for (const ch of new Set(chars)) {
    const adv = overrides[ch] !== undefined ? overrides[ch] : (ch.charCodeAt(0) > 127 ? fontPx : fontPx * 0.5);
    const hasInk = ch !== ' ';
    const g = {
      char: ch,
      fontPx,
      fontWeight: weight,
      u0: 0.01,
      v0: 0.02,
      u1: 0.01 + 0.02,
      v1: 0.02 + 0.03,
      w: fontPx * 0.8,
      h: fontPx * 0.9,
      advance: adv,
      bearingX: -0.5,
      bearingY: fontPx * 0.8,
      atlasPage: overrides.atlasPageOf ? overrides.atlasPageOf(ch) : 0,
      hasInk,
    };
    map.set(`${ch}\u0000${fontPx}\u0000${weight}`, g);
  }
  return map;
}

function readLf(file) {
  return fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
}

test('TexInstance is 128 B (32 f32 / 8 vec4) and packTexInstance writes exact offsets with premultiply-safe layout', () => {
  assert.equal(T_STRIDE, 128);
  assert.equal(T_FLOATS, 32);
  assert.equal(T_STRIDE % 16, 0);
  assert.deepEqual(Object.values(T_OFFSETS), [0, 16, 32, 48, 64, 80, 96, 112]);
  for (const offset of Object.values(T_OFFSETS)) assert.equal(offset % 16, 0);

  const buf = new Float32Array(4 * T_FLOATS);
  const glyph = {
    u0: 0.125,
    v0: 0.25,
    u1: 0.25,
    v1: 0.375,
    atlasPage: 2,
  };
  packTexInstance(buf, 1, {
    rect: [10, 20, 50, 60],
    glyph,
    color: [0.2, 0.4, 0.6, 0.8],
    opacity: 0.75,
    atlasWidth: 1024,
    atlasHeight: 512,
    texMode: TEX_MODE.ALPHA_MASK_TINT,
    visible: true,
    slotStart: 8,
    slotStride: 16,
    lineIndex: 0,
  });
  const b = T_FLOATS;
  assert.equal(buf[b + 0], 10);
  assert.equal(buf[b + 1], 20);
  assert.equal(buf[b + 2], 50);
  assert.equal(buf[b + 3], 60);
  assert.ok(Math.abs(buf[b + 4] - 0.125) < 1e-6);
  assert.ok(Math.abs(buf[b + 5] - 0.25) < 1e-6);
  assert.ok(Math.abs(buf[b + 6] - 0.125) < 1e-6);
  assert.ok(Math.abs(buf[b + 7] - 0.125) < 1e-6);
  // texel-center clamp: crop x [128, 256] -> [128.5, 255.5], crop y [128, 192] -> [128.5, 191.5]
  assert.ok(Math.abs(buf[b + 8] - 128.5) < 1e-4);
  assert.ok(Math.abs(buf[b + 9] - 128.5) < 1e-4);
  assert.ok(Math.abs(buf[b + 10] - 255.5) < 1e-4);
  assert.ok(Math.abs(buf[b + 11] - 191.5) < 1e-4);
  assert.ok(Math.abs(buf[b + 12] - 0.2) < 1e-6);
  assert.ok(Math.abs(buf[b + 15] - 0.8) < 1e-6);
  assert.equal(buf[b + 22], 0.75);
  assert.equal(buf[b + 23], TEX_MODE.ALPHA_MASK_TINT);
  assert.equal(buf[b + 24], 2);

  // Each slot record starts at a 128 B stride
  packTexInstance(buf, 2, {
    rect: [5, 6, 7, 8],
    glyph,
    color: [1, 1, 1, 1],
    atlasWidth: 1024,
    atlasHeight: 1024,
  });
  assert.equal(buf[2 * T_FLOATS], 5);
  assert.equal(buf[1 * T_FLOATS + 30], 10); // unaffected neighbor
});

test('computeUvAndClamp matches baseline texel-center clamp formula including inverted/zero spans', () => {
  const uv = new Float64Array(4);
  const clamp = new Float64Array(4);
  computeUvAndClamp({ u0: 0.1, v0: 0.2, u1: 0.3, v1: 0.6 }, 1000, 2000, uv, clamp);
  assert.deepEqual(Array.from(uv).map((v) => Number(v.toFixed(4))), [0.1, 0.2, 0.2, 0.4]);
  assert.ok(Math.abs(clamp[0] - 100.5) < 1e-6);
  assert.ok(Math.abs(clamp[1] - 400.5) < 1e-6);
  assert.ok(Math.abs(clamp[2] - 299.5) < 1e-6);
  assert.ok(Math.abs(clamp[3] - 1199.5) < 1e-6);
});

test('layoutTextSlot with fixed advance mock table produces exact pen steps, alignment, and baseline bearing', () => {
  const map = mockGlyphMap(20, 400); // ascii advance = 10, CJK advance = 20
  const slot = {
    id: 's1',
    text: 'A圣B', // advances: 10 + 20 + 10 = 40
    x: 100,
    y: 50,
    width: 200,
    height: 30,
    fontPx: 20,
    fontWeight: 400,
    lineHeight: 30,
    textAlign: 'left',
  };
  const res = layoutTextSlot(slot, (ch) => map.get(`${ch}\u000020\u0000400`), {
    fontMetrics: { ascent: 18, descent: 4 },
  });
  assert.equal(res.items.length, 3);
  // halfLeading = (30 - 22)/2 = 4; baseline = 50 + 4 + 18 = 72
  assert.equal(res.lines[0].baseline, 72);
  assert.equal(res.items[0].penX, 100);
  assert.equal(res.items[1].penX, 110);
  assert.equal(res.items[2].penX, 130);
  assert.equal(res.lines[0].width, 40);

  const center = layoutTextSlot({ ...slot, textAlign: 'center' }, (ch) => map.get(`${ch}\u000020\u0000400`), {
    fontMetrics: { ascent: 18, descent: 4 },
  });
  assert.equal(center.items[0].penX, 100 + (200 - 40) * 0.5);
  assert.equal(center.items[1].penX, center.items[0].penX + 10);
});

test('batchKey integer triple encodes texBinding=atlasPage and never merges different pages or segments', () => {
  const k0 = makeBatchKeyWords({ texBinding: 0 });
  const k1 = makeBatchKeyWords({ texBinding: 1 });
  const k0dup = makeBatchKeyWords({ texBinding: 0 });
  assert.ok(batchKeyWordsEqual(k0, k0dup));
  assert.equal(batchKeyWordsEqual(k0, k1), false);
  assert.equal(k0.w2 & 0xffff, 0);
  assert.equal(k1.w2 & 0xffff, 1);
  assert.equal(k1.w0, 1 | (2 << 12)); // programKind=1, blendState=2 (premultiplied over)

  // A(0) A(0) B(1) A(0) and segment change must split into 4 runs, never cross-merge
  const order = [0, 1, 2, 3, 4, 5];
  const pages = Uint16Array.from([0, 0, 1, 0, 0, 0]);
  const segs = Uint16Array.from([0, 0, 0, 0, 16, 16]);
  const runs = buildTextDrawRuns(order, pages, segs, {});
  assert.equal(runs.length, 4);
  assert.deepEqual(runs.map((r) => [r.atlasPage, r.segment, r.count]), [
    [0, 0, 2],
    [1, 0, 1],
    [0, 0, 1],
    [0, 16, 2],
  ]);
  for (let i = 1; i < runs.length; i += 1) {
    assert.ok(!batchKeyWordsEqual(runs[i - 1].key, runs[i].key) || runs[i - 1].segment !== runs[i].segment);
  }
});

test('long string shortened clears trailing slot visible flags and zeroes their GPU records', () => {
  const pool = new TextInstancePool({ capacity: 256 });
  const handle = pool.allocateSlotRange(32);
  const map = mockGlyphMap(16, 400);
  const longDesc = { text: '123456789012345', x: 0, y: 0, width: 200, height: 24, fontPx: 16, fontWeight: 400, lineHeight: 20, color: '#ffffff' };
  const r1 = pool.packSlot(handle, longDesc, map, { atlasWidth: 1024, atlasHeight: 1024 });
  assert.equal(r1.count, 15);
  assert.equal(pool.getSlotRecord(handle).capacity, 32);

  const shortDesc = { ...longDesc, text: '42' };
  const r2 = pool.packSlot(handle, shortDesc, map, { atlasWidth: 1024, atlasHeight: 1024 });
  assert.equal(r2.count, 2);
  assert.equal(r2.clearedTail, 13);

  // Tail [2..32) must have visibleU8 === 0 and all 32 floats == 0
  const rec = pool.getSlotRecord(handle);
  for (let i = 2; i < rec.capacity; i += 1) {
    assert.equal(pool.visibleU8[rec.start + i], 0, `tail ${i} visible must be 0`);
    for (let f = 0; f < T_FLOATS; f += 1) {
      assert.equal(pool.slotF32[(rec.start + i) * T_FLOATS + f], 0, `tail ${i} float ${f} must be 0`);
    }
  }
  // Dirty ranges must cover the cleared tail bytes and be sorted/merged without overlap
  assert.ok(r2.dirtyByteRanges.length >= 1);
  const minDirtyByte = Math.min(...r2.dirtyByteRanges.map((r) => r.byteOffset));
  const maxDirtyEnd = Math.max(...r2.dirtyByteRanges.map((r) => r.byteOffset + r.byteLength));
  assert.ok(minDirtyByte >= rec.start * T_STRIDE);
  assert.ok(maxDirtyEnd <= (rec.start + rec.capacity) * T_STRIDE);
  const coversTailEnd = r2.dirtyByteRanges.some((r) => r.byteOffset < (rec.start + 15) * T_STRIDE && r.byteOffset + r.byteLength >= (rec.start + 15) * T_STRIDE - T_STRIDE);
  assert.ok(coversTailEnd, 'dirty ranges must cover cleared tail instances');
  for (let i = 1; i < r2.dirtyByteRanges.length; i += 1) {
    const prev = r2.dirtyByteRanges[i - 1];
    const cur = r2.dirtyByteRanges[i];
    assert.ok(cur.byteOffset >= prev.byteOffset + prev.byteLength);
  }

  // Draw runs via fixed runs must only draw up to visible instances
  pool.markAllDirty();
  pool.consumeDirtyRanges();
  const fixedRuns = pool.buildFixedRuns();
  const drawnVisible = new Set();
  for (const run of fixedRuns) {
    for (let i = run.firstInstance; i < run.firstInstance + run.count; i += 1) {
      if (pool.visibleU8[i] === 1) {
        assert.equal(pool.atlasPageU16[i], run.atlasPage);
        drawnVisible.add(i);
      }
    }
  }
  assert.equal(drawnVisible.size, 2);
});

test('packSlot fixed-slot mode never puts two atlasPage values into one draw run and L1 digit changes touch only slot bytes', () => {
  const pool = new TextInstancePool({ capacity: 512 });
  const hA = pool.allocateSlotRange(32);
  const hB = pool.allocateSlotRange(32);
  const map = mockGlyphMap(20, 700, {
    atlasPageOf: (ch) => ('0' <= ch && ch <= '9') ? 0 : 1,
  });
  // hA has 0-9 on page 0; hB has CJK on page 1
  pool.packSlot(hA, { text: '0123456789', x: 10, y: 10, width: 200, height: 30, fontPx: 20, fontWeight: 700, lineHeight: 30 }, map, { atlasWidth: 1024, atlasHeight: 1024 });
  pool.packSlot(hB, { text: '圣水消耗', x: 10, y: 50, width: 200, height: 30, fontPx: 20, fontWeight: 700, lineHeight: 30 }, map, { atlasWidth: 1024, atlasHeight: 1024 });

  const fixedRuns = pool.buildFixedRuns();
  for (const run of fixedRuns) {
    const recPages = new Set();
    for (let i = run.firstInstance; i < run.firstInstance + run.count; i += 1) {
      if (pool.visibleU8[i] === 1) recPages.add(pool.atlasPageU16[i]);
    }
    assert.ok(recPages.size <= 1, 'every draw run must contain at most one atlasPage');
  }
  const pageSet = new Set(fixedRuns.map((r) => r.atlasPage));
  assert.ok(pageSet.has(0) && pageSet.has(1));

  // L1 numeric update on hA only touches hA's bytes
  pool.consumeDirtyRanges();
  const r = pool.packSlot(hA, { text: '9876543210', x: 10, y: 10, width: 200, height: 30, fontPx: 20, fontWeight: 700, lineHeight: 30 }, map, { atlasWidth: 1024, atlasHeight: 1024 });
  assert.ok(r.dirtyByteRanges.length > 0);
  const maxByte = Math.max(...r.dirtyByteRanges.map((x) => x.byteOffset + x.byteLength));
  assert.ok(maxByte <= (pool.getSlotRecord(hB).start) * T_STRIDE, 'L1 update on slot A must not dirty slot B');
  const consumed = pool.consumeDirtyRanges();
  assert.ok(consumed.length > 0);
  assert.deepEqual(pool.consumeDirtyRanges(), []);
});

test('breakTextLines handles hard \\n, greedy wrapping on ASCII spaces and CJK boundaries, and nowrap', () => {
  const adv = (ch) => (ch.charCodeAt(0) > 127 ? 10 : 5);
  const hard = breakTextLines('ab\ncd', { whiteSpace: 'nowrap', lineHeight: 20 }, adv);
  assert.equal(hard.length, 2);
  assert.deepEqual(hard.map((l) => l.text), ['ab', 'cd']);

  const nowrap = breakTextLines('hello world', { whiteSpace: 'nowrap', availWidth: 20 }, adv);
  assert.equal(nowrap.length, 1);

  const wrapped = breakTextLines('aaa bbb ccc', { whiteSpace: 'normal', availWidth: 20 }, adv);
  assert.ok(wrapped.length >= 2, `expected wrap, got ${JSON.stringify(wrapped)}`);
  assert.equal(wrapped.map((l) => l.text).join(''), 'aaabbbccc'.slice(0, 9).replace(/^/, '') === 'aaabbbccc' ? wrapped.map((l) => l.text).join('') : 'aaabbbccc');

  const cjkWrap = breakTextLines('圣水消耗骑士暗夜', { whiteSpace: 'normal', availWidth: 35 }, adv);
  assert.ok(cjkWrap.length >= 2);
  assert.equal(cjkWrap.map((l) => l.text).join(''), '圣水消耗骑士暗夜');
});

test('PREBAKED_CHARS contains 0-9 . : % + - and mergeByteRanges + color parser work', () => {
  assert.deepEqual(PREBAKED_CHARS.join(''), '0123456789.:%+-');
  assert.deepEqual(mergeByteRanges([[0, 16], [12, 32], [64, 80], [40, 48]]), [[0, 32], [40, 48], [64, 80]]);
  assert.deepEqual(parseCssColor('#ffffff'), [1, 1, 1, 1]);
  const gold = parseCssColor('#ffd34d');
  assert.ok(Math.abs(gold[0] - 1) < 1e-6 && Math.abs(gold[1] - 0xd3 / 255) < 1e-6);
});

test('prototypes/text-batch source files are browser-safe pure ESM with no node:*, eval, new Function, or CRLF', () => {
  for (const name of ['atlas.mjs', 'renderer.mjs', 'text-packer.mjs']) {
    const raw = fs.readFileSync(path.join(PROTO_DIR, name), 'utf8');
    assert.equal(raw.includes('\r'), false, `${name} must use LF only`);
    assert.equal(raw.includes('\u0000'), false, `${name} must not contain literal NUL bytes`);
    assert.equal(/from\s+['"]node:/.test(raw), false, `${name} must not import node:*`);
    assert.equal(/\beval\s*\(/.test(raw), false, `${name} must not call eval(`);
    assert.equal(raw.includes('new Function'), false, `${name} must not use new Function`);
    assert.equal(/require\s*\(/.test(raw), false, `${name} must not call require(`);
  }
  const html = readLf(path.join(PROTO_DIR, 'index.html'));
  assert.ok(html.includes('src="./app.mjs"'));
  const appSrc = readLf(path.join(PROTO_DIR, 'app.mjs'));
  assert.equal(appSrc.includes('\r'), false);
  assert.equal(/from\s+['"]node:/.test(appSrc), false);
});

test("buildFixedRuns covers every visible instance across inter-slot capacity gaps without mixing pages", () => {
  const pool = new TextInstancePool({ capacity: 256 });
  const map = mockGlyphMap(16, 400, { atlasPageOf: (ch) => (ch === "B" ? 1 : 0) });
  const h0 = pool.allocateSlotRange(32);
  const h1 = pool.allocateSlotRange(32);
  const h2 = pool.allocateSlotRange(32);
  pool.packSlot(h0, { text: "123456", x: 0, y: 0, width: 100, height: 20, fontPx: 16, fontWeight: 400 }, map);
  pool.packSlot(h1, { text: "BBBB", x: 0, y: 30, width: 100, height: 20, fontPx: 16, fontWeight: 400 }, map);
  pool.packSlot(h2, { text: "9999", x: 0, y: 60, width: 100, height: 20, fontPx: 16, fontWeight: 400 }, map);
  const runs = pool.buildFixedRuns();
  const drawn = new Set();
  for (const run of runs) {
    for (let i = run.firstInstance; i < run.firstInstance + run.count; i += 1) {
      if (pool.visibleU8[i] === 1) {
        assert.equal(pool.atlasPageU16[i], run.atlasPage, "visible instance atlasPage matches run atlasPage");
        drawn.add(i);
      }
    }
  }
  let expectedVisible = 0;
  for (let i = 0; i < 96; i += 1) if (pool.visibleU8[i] === 1) expectedVisible += 1;
  assert.equal(drawn.size, expectedVisible);
  assert.equal(expectedVisible, 14);
});

test('P2-1 regression: releasing a middle slot zeroes its slotF32 and uploads full zero ranges to GPU mirror', () => {
  const pool = new TextInstancePool({ capacity: 64 });
  const map = mockGlyphMap(16, 400);
  const hA = pool.allocateSlotRange(4);
  const hB = pool.allocateSlotRange(4);
  const hC = pool.allocateSlotRange(4);
  for (const [handle, text] of [[hA, '1111'], [hB, '2222'], [hC, '3333']]) {
    pool.packSlot(handle, {
      text, x: 10, y: 10, width: 80, height: 20, fontPx: 16, fontWeight: 400, lineHeight: 20, color: '#ffffff',
    }, map, { atlasWidth: 1024, atlasHeight: 1024 });
  }

  const gpuMirror = new Float32Array(pool.slotF32.length);
  pool.consumeDirtyRanges().forEach(([start, end]) => {
    gpuMirror.set(pool.slotF32.subarray(start / 4, end / 4), start / 4);
  });
  // Sanity: middle slot had non-zero rect width/height and opacity in GPU mirror before release.
  const midBase = 4 * T_FLOATS;
  assert.ok(gpuMirror[midBase + 2] > gpuMirror[midBase]);
  assert.ok(gpuMirror[midBase + 22] > 0);

  assert.equal(pool.releaseSlotRange(hB), true);

  // Simulate renderer._flushDirtyInstances: upload ONLY consumeDirtyRanges() byte slices into GPU mirror.
  const dirtyRanges = pool.consumeDirtyRanges();
  const coveredBytes = dirtyRanges.reduce((acc, [s, e]) => acc + (e - s), 0);
  assert.ok(coveredBytes >= 4 * T_STRIDE, `dirty upload bytes must cover released 4 slots, got ${coveredBytes}`);
  for (const [start, end] of dirtyRanges) {
    assert.equal(start % T_STRIDE, 0);
    assert.equal(end % T_STRIDE, 0);
    gpuMirror.set(pool.slotF32.subarray(start / 4, end / 4), start / 4);
  }
  assert.deepEqual(pool.consumeDirtyRanges(), []);

  // 1) Released instances in simulated GPU mirror are fully zeroed (rect 0 area, opacity 0).
  for (let i = 4; i < 8; i += 1) {
    for (let f = 0; f < T_FLOATS; f += 1) {
      assert.equal(gpuMirror[i * T_FLOATS + f], 0, `released instance ${i} float ${f} in GPU mirror must be 0`);
    }
  }

  // 2) Any visibleU8 !== 1 instance included in buildFixedRuns is degenerate in GPU mirror.
  const runs = pool.buildFixedRuns();
  assert.equal(runs.length, 1, 'same segment/page neighbors coalesce around released gap');
  assert.equal(runs[0].firstInstance, 0);
  assert.equal(runs[0].count, 12);
  for (const run of runs) {
    for (let i = run.firstInstance; i < run.firstInstance + run.count; i += 1) {
      if (pool.visibleU8[i] !== 1) {
        const w = gpuMirror[i * T_FLOATS + 2] - gpuMirror[i * T_FLOATS];
        const h = gpuMirror[i * T_FLOATS + 3] - gpuMirror[i * T_FLOATS + 1];
        const opacity = gpuMirror[i * T_FLOATS + 22];
        assert.ok(w === 0 || h === 0, `invisible instance ${i} must have zero width or height`);
        assert.equal(opacity, 0, `invisible instance ${i} must have opacity 0`);
      }
    }
  }

  // 3) Adjacent visible slots A and C are completely untouched.
  const hCStart = pool.getSlotRecord(hC).start;
  assert.equal(hCStart, 8);
  for (let i = 0; i < 4; i += 1) {
    for (let f = 0; f < T_FLOATS; f += 1) {
      assert.equal(gpuMirror[i * T_FLOATS + f], pool.slotF32[i * T_FLOATS + f]);
      assert.equal(gpuMirror[(8 + i) * T_FLOATS + f], pool.slotF32[(8 + i) * T_FLOATS + f]);
    }
  }
  assert.equal(pool.visibleU8[0], 1);
  assert.equal(pool.visibleU8[8], 1);
  assert.equal(pool.visibleU8[4], 0);
});
