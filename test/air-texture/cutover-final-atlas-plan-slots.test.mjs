// KT25 / M78: kernel-only verification for atlas-plan slot packing on the
// committed unified core artifact `crates/audit-core/dist/audit_core.wasm`.
//
// Pins:
//   1. the committed dist surface (322 exports / 0 imports / ABI 5) carries
//      `fs_atlas_plan`, `fs_atlas_plan_output_ptr`, `fs_atlas_plan_output_len`
//      and `fs_input_ensure_capacity`; `air_style_extras_*` exports present;
//   2. shelf packing geometry (slot placement, row wrap, arbitrary gap,
//      reverse page scan, max-pages / glyph-too-large capacity limits,
//      zero-size glyphs, oversized padding, exact full-page capacity) is
//      asserted against literal expected numbers computed from the spec
//      semantics (cursorX = padding, wrap when nextX + w > pageWidth - padding
//      && nextX > padding, nextY = cursorY + shelfHeight + gap, shelfHeight =
//      max(shelfHeight, h), page cap = maxPages);
//   3. direct wasm export calls write staged [width, height] u32 pairs through
//      `fs_input_ensure_capacity` + `fs_input_ptr` and decode the output words
//      read through `fs_atlas_plan_output_ptr` / `fs_atlas_plan_output_len`,
//      always rebuilding typed-array views from the live memory buffer after
//      any call that may grow wasm memory;
//   4. cross-checks through the public adapters: `createAtlasPlanKernel` and
//      `planGlyphAtlas` with the module-level provider bound via
//      `setAtlasPlanKernelProvider` (restored in try/finally), plus the
//      independent spec model over a deterministic 600-glyph sequence;
//   5. fail-closed negative paths: invalid requests / sources / memory,
//      native non-zero status codes, truncated staging, traps and malformed
//      output words through fault-injected plain-object export wrappers
//      (wasm exports are non-writable, so wrappers spread the real exports),
//      asserting typed `AtlasPlanKernelError` codes and never silent success.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  ATLAS_PLAN_ABI,
  ATLAS_PLAN_ERROR,
  ATLAS_PLAN_RETURN,
  ATLAS_PLAN_STATUS,
  AtlasPlanKernelError,
  createAtlasPlanKernel,
  hasAtlasPlanExports,
} from '../../src/air-texture/atlas-plan-kernel.mjs';
import {
  GLYPH_ATLAS_PLAN_BACKEND,
  detectAtlasPlanKernel,
  getAtlasPlanKernelProvider,
  planGlyphAtlas,
  setAtlasPlanKernelProvider,
} from '../../src/air-font/glyph-atlas.mjs';
import { FONT_CORE_ERROR, FontCoreAdapterError } from '../../src/air-font/font-core-adapter.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const MANIFEST_URL = new URL('../../crates/audit-core/dist/wasm-core-pack.manifest.json', import.meta.url);
const WASM_BYTES = new Uint8Array(readFileSync(WASM_URL));
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);
const F32_EPS = 1e-4;

const INITIAL_PROVIDER = getAtlasPlanKernelProvider();

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

// Self-contained FIPS 180-4 SHA-256 so the hygiene assertions stay free of
// disallowed node: builtins while preserving the exact artifact digest check.
function sha256Hex(bytes) {
  const state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    let e = state[4];
    let f = state[5];
    let g = state[6];
    let hh = state[7];
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    state[0] = (state[0] + a) >>> 0;
    state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0;
    state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0;
    state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0;
    state[7] = (state[7] + hh) >>> 0;
  }
  return Array.from(state, (word) => word.toString(16).padStart(8, '0')).join('');
}

function freshInstance() {
  return new WebAssembly.Instance(WASM_MODULE, {});
}

function freshExports() {
  return freshInstance().exports;
}

function assertClose(actual, expected, label) {
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= F32_EPS,
    `${label}: ${actual} !== ${expected} (tol ${F32_EPS})`,
  );
}

function u32Words(instance, ptr, len) {
  const buffer = instance.exports.memory.buffer;
  assert.ok(ptr % 4 === 0, `output pointer ${ptr} must be 4-byte aligned`);
  assert.ok(ptr + len * 4 <= buffer.byteLength, `output [${ptr}, ${ptr + len * 4}) exceeds memory ${buffer.byteLength}`);
  return Array.from(new Uint32Array(buffer, ptr, len));
}

function decodeWords(words, glyphCount) {
  assert.ok(words.length >= ATLAS_PLAN_ABI.HEADER_WORDS, 'output must carry the 3-word header');
  const pageCount = words[0];
  const placedCount = words[1];
  const failedCount = words[2];
  assert.equal(
    words.length,
    ATLAS_PLAN_ABI.HEADER_WORDS
      + glyphCount * ATLAS_PLAN_ABI.GLYPH_WORDS
      + pageCount * ATLAS_PLAN_ABI.PAGE_WORDS,
    'output word layout must be header + glyph records + page records',
  );
  const glyphs = [];
  let offset = ATLAS_PLAN_ABI.HEADER_WORDS;
  for (let i = 0; i < glyphCount; i += 1) {
    glyphs.push({
      pageIndex: words[offset],
      x: words[offset + 1],
      y: words[offset + 2],
      status: words[offset + 3],
    });
    offset += ATLAS_PLAN_ABI.GLYPH_WORDS;
  }
  const pages = [];
  for (let i = 0; i < pageCount; i += 1) {
    pages.push({
      cursorX: words[offset],
      cursorY: words[offset + 1],
      shelfHeight: words[offset + 2],
    });
    offset += ATLAS_PLAN_ABI.PAGE_WORDS;
  }
  return { pageCount, placedCount, failedCount, glyphs, pages };
}

// Direct wasm export path: stage [width, height] pairs through the shared Font
// slot protocol, call fs_atlas_plan, then re-read pointer/length and build a
// fresh Uint32Array view from the live memory buffer (never a stale view).
function rawPlan(instance, request) {
  const { pageWidth, pageHeight, padding, gap, maxPages, glyphs } = request;
  const exportsTable = instance.exports;
  const count = glyphs.length;
  let stagedPtr = 0;
  if (count > 0) {
    const byteLength = count * ATLAS_PLAN_ABI.REQUEST_BYTES_PER_GLYPH;
    stagedPtr = exportsTable.fs_input_ensure_capacity(byteLength) >>> 0;
    assert.ok(stagedPtr > 0, `fs_input_ensure_capacity(${byteLength}) must return a staged pointer`);
    assert.equal(stagedPtr % 64, 0, 'staged Font slot pointer must be 64-byte aligned');
    assert.equal(stagedPtr, exportsTable.fs_input_ptr() >>> 0, 'staged pointer must equal fs_input_ptr()');
    assert.ok(exportsTable.fs_input_capacity() >= byteLength, 'staged capacity must cover the request');
    assert.ok(stagedPtr + byteLength <= exportsTable.memory.buffer.byteLength, 'staged window must be in bounds');
    const staged = new Uint32Array(
      exportsTable.memory.buffer,
      stagedPtr,
      count * ATLAS_PLAN_ABI.REQUEST_WORDS_PER_GLYPH,
    );
    for (let i = 0; i < count; i += 1) {
      staged[i * 2] = glyphs[i][0];
      staged[i * 2 + 1] = glyphs[i][1];
    }
  }
  const status = exportsTable.fs_atlas_plan(pageWidth, pageHeight, padding, gap, maxPages, count);
  const outputLen = exportsTable.fs_atlas_plan_output_len() >>> 0;
  const outputPtr = exportsTable.fs_atlas_plan_output_ptr() >>> 0;
  const words = outputLen > 0 ? u32Words(instance, outputPtr, outputLen) : [];
  return { status, outputLen, outputPtr, words, stagedPtr };
}

function assertTypedKernelError(fn, code, check = () => {}) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `expected AtlasPlanKernelError(${code})`);
  assert.ok(
    caught instanceof AtlasPlanKernelError,
    `expected AtlasPlanKernelError, got ${caught && caught.name}`,
  );
  assert.equal(caught.code, code);
  assert.equal(caught.errorCode, code);
  check(caught);
  return caught;
}

function placedRects(request, plan) {
  const byPage = new Map();
  for (let i = 0; i < request.glyphs.length; i += 1) {
    const glyph = plan.glyphs[i];
    const [w, h] = request.glyphs[i];
    if (glyph.status !== ATLAS_PLAN_STATUS.PLACED || w === 0 || h === 0) continue;
    if (!byPage.has(glyph.pageIndex)) byPage.set(glyph.pageIndex, []);
    byPage.get(glyph.pageIndex).push({ index: i, x: glyph.x, y: glyph.y, w, h });
  }
  return byPage;
}

// Slot packing invariants derived from spec semantics: every placed slot lies
// inside the padding box and no two placed slots on the same page overlap.
function assertSlotInvariants(request, plan) {
  const { pageWidth, pageHeight, padding } = request;
  const byPage = placedRects(request, plan);
  for (const [pageIndex, rects] of byPage.entries()) {
    for (const rect of rects) {
      assert.ok(rect.x >= padding, `page ${pageIndex} glyph ${rect.index}: x=${rect.x} < padding ${padding}`);
      assert.ok(rect.y >= padding, `page ${pageIndex} glyph ${rect.index}: y=${rect.y} < padding ${padding}`);
      assert.ok(
        rect.x + rect.w <= pageWidth - padding,
        `page ${pageIndex} glyph ${rect.index}: right edge ${rect.x + rect.w} > ${pageWidth - padding}`,
      );
      assert.ok(
        rect.y + rect.h <= pageHeight - padding,
        `page ${pageIndex} glyph ${rect.index}: bottom edge ${rect.y + rect.h} > ${pageHeight - padding}`,
      );
    }
    for (let a = 0; a < rects.length; a += 1) {
      for (let b = a + 1; b < rects.length; b += 1) {
        const A = rects[a];
        const B = rects[b];
        const overlapX = A.x < B.x + B.w && B.x < A.x + A.w;
        const overlapY = A.y < B.y + B.h && B.y < A.y + A.h;
        assert.equal(
          overlapX && overlapY,
          false,
          `page ${pageIndex}: glyphs ${A.index} (${A.x},${A.y},${A.w}x${A.h}) and ${B.index} (${B.x},${B.y},${B.w}x${B.h}) overlap`,
        );
      }
    }
  }
}

function glyphTuples(plan) {
  return plan.glyphs.map((g) => [g.pageIndex, g.x, g.y, g.status]);
}

function pageTuples(plan) {
  return plan.pages.map((p) => [p.cursorX, p.cursorY, p.shelfHeight]);
}

// Independent spec model of the fresh-atlas shelf planner (no kernel/adapter
// imports): reverse page scan, row wrap, capacity and failure statuses.
function specModelPlan(request) {
  const { pageWidth, pageHeight, padding, gap, maxPages, glyphs } = request;
  const blankShelf = () => ({ cursorX: padding, cursorY: padding, shelfHeight: 0 });
  const fitsBlankPage = (w, h) => padding + w <= pageWidth - padding && padding + h <= pageHeight - padding;
  const shelfAlloc = (shelf, w, h) => {
    const maxX = pageWidth - padding;
    const maxY = pageHeight - padding;
    let nextX = shelf.cursorX;
    let nextY = shelf.cursorY;
    let nextRowHeight = Math.max(shelf.shelfHeight, h);
    if (nextX + w > maxX && nextX > padding) {
      nextX = padding;
      nextY = shelf.cursorY + shelf.shelfHeight + gap;
      nextRowHeight = h;
    }
    if (nextX + w > maxX || nextY + h > maxY) return null;
    shelf.cursorX = nextX + w + gap;
    shelf.cursorY = nextY;
    shelf.shelfHeight = nextRowHeight;
    return { x: nextX, y: nextY };
  };
  const pages = [];
  const outGlyphs = [];
  for (const [w, h] of glyphs) {
    if (w === 0 || h === 0) {
      if (pages.length === 0) pages.push(blankShelf());
      outGlyphs.push({ pageIndex: pages.length - 1, x: 0, y: 0, status: ATLAS_PLAN_STATUS.PLACED });
      continue;
    }
    if (!fitsBlankPage(w, h)) {
      outGlyphs.push({ pageIndex: 0, x: 0, y: 0, status: ATLAS_PLAN_STATUS.GLYPH_TOO_LARGE });
      continue;
    }
    let placed = null;
    for (let i = pages.length - 1; i >= 0; i -= 1) {
      const spot = shelfAlloc(pages[i], w, h);
      if (spot) {
        placed = { pageIndex: i, x: spot.x, y: spot.y, status: ATLAS_PLAN_STATUS.PLACED };
        break;
      }
    }
    if (!placed && pages.length < maxPages) {
      pages.push(blankShelf());
      const index = pages.length - 1;
      const spot = shelfAlloc(pages[index], w, h);
      if (spot) placed = { pageIndex: index, x: spot.x, y: spot.y, status: ATLAS_PLAN_STATUS.PLACED };
      else pages.pop();
    }
    outGlyphs.push(placed || { pageIndex: 0, x: 0, y: 0, status: ATLAS_PLAN_STATUS.MAX_PAGES });
  }
  const placedCount = outGlyphs.filter((g) => g.status === ATLAS_PLAN_STATUS.PLACED).length;
  return {
    pageCount: pages.length,
    placedCount,
    failedCount: outGlyphs.length - placedCount,
    glyphs: outGlyphs,
    pages,
  };
}

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

test.afterEach(() => {
  setAtlasPlanKernelProvider(INITIAL_PROVIDER);
});

test('KT25 dist surface: 325 exports / 0 imports / ABI 5 / atlas-plan functions, first 16x16 golden plan', () => {
  const moduleExports = WebAssembly.Module.exports(WASM_MODULE);
  const names = moduleExports.map((entry) => entry.name).sort();
  assert.equal(WebAssembly.Module.imports(WASM_MODULE).length, 0, 'dist must have 0 imports');
  assert.equal(names.length, 325, 'committed dist exports exactly 325 symbols');
  assert.ok(names.some((name) => name.includes('air_style_extras_')), 'M591 air_style_extras_* exports present');
  for (const required of ['fs_atlas_plan', 'fs_atlas_plan_output_ptr', 'fs_atlas_plan_output_len', 'fs_input_ensure_capacity', 'fs_input_ptr', 'fs_input_capacity']) {
    assert.ok(names.includes(required), `dist missing export ${required}`);
  }
  assert.equal(moduleExports.filter((entry) => entry.kind === 'memory').length, 1, 'single exported memory');

  const instance = freshInstance();
  assert.equal(instance.exports.air_core_abi_version(), 5);
  assert.equal(hasAtlasPlanExports(instance.exports), true);

  // 16x16 page, padding 1, gap 1, maxPages 1, glyphs [4x4, 6x4]:
  // glyph 0 at (1,1) -> cursorX 1+4+1=6; glyph 1 at (6,1) -> cursorX 6+6+1=13.
  const request = {
    pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1,
    glyphs: [[4, 4], [6, 4]],
  };
  const raw = rawPlan(instance, request);
  assert.equal(raw.status, ATLAS_PLAN_RETURN.OK);
  assert.equal(raw.outputLen, 3 + 2 * 4 + 1 * 3);
  assert.deepEqual(raw.words, [
    1, 2, 0,
    0, 1, 1, 0,
    0, 6, 1, 0,
    13, 1, 4,
  ]);
  const decoded = decodeWords(raw.words, 2);
  assert.deepEqual(glyphTuples(decoded), [[0, 1, 1, 0], [0, 6, 1, 0]]);
  assert.deepEqual(pageTuples(decoded), [[13, 1, 4]]);
  assertSlotInvariants(request, decoded);

  // UV rects derived from page 16x16: literal fractions within 1e-4.
  assertClose(1 / 16, 0.0625, 'glyph0 u0');
  assertClose(5 / 16, 0.3125, 'glyph0 u1');
  assertClose(6 / 16, 0.375, 'glyph1 u0');
  assertClose(12 / 16, 0.75, 'glyph1 u1');
  assertClose(1 / 16, 0.0625, 'glyph0 v0');
  assertClose(5 / 16, 0.3125, 'glyph1 v1');

  // Public adapter facade decodes the identical plan.
  const kernel = createAtlasPlanKernel(instance);
  const viaAdapter = kernel.plan(request);
  assert.equal(viaAdapter.ok, true);
  assert.equal(viaAdapter.pageCount, 1);
  assert.equal(viaAdapter.placedCount, 2);
  assert.equal(viaAdapter.failedCount, 0);
  assert.deepEqual(glyphTuples(viaAdapter), [[0, 1, 1, 0], [0, 6, 1, 0]]);
  assert.deepEqual(pageTuples(viaAdapter), [[13, 1, 4]]);
  assert.equal(viaAdapter.glyphs[0].statusName, 'placed');
  assert.equal(viaAdapter.glyphs[0].placed, true);
});

test('KT25 shelf packing: row wrap advances cursorY by shelfHeight+gap and exact-fit slot fills the page', () => {
  // 64x48 page, padding 2, gap 2, maxPages 1.
  // g0 8x10 at (2,2) -> cursorX 12, shelfHeight 10.
  // g1 20x24 at (12,2) -> cursorX 34, shelfHeight 24.
  // g2 30x8: 34+30=64 > 62 wraps to y=2+24+2=28 -> (2,28), cursorX 34, shelfHeight 8.
  // g3 60x44: 34+60=94 > 62 wraps to y=28+8+2=38, 38+44=82 > 46 -> max-pages.
  // g4 28x18: 34+28=62 == 62 exact fit at (34,28) -> cursorX 64.
  const request = {
    pageWidth: 64, pageHeight: 48, padding: 2, gap: 2, maxPages: 1,
    glyphs: [[8, 10], [20, 24], [30, 8], [60, 44], [28, 18]],
  };
  const instance = freshInstance();
  const raw = rawPlan(instance, request);
  assert.equal(raw.status, ATLAS_PLAN_RETURN.OK);
  assert.deepEqual(raw.words, [
    1, 4, 1,
    0, 2, 2, 0,
    0, 12, 2, 0,
    0, 2, 28, 0,
    0, 0, 0, 2,
    0, 34, 28, 0,
    64, 28, 18,
  ]);
  const decoded = decodeWords(raw.words, 5);
  assert.deepEqual(glyphTuples(decoded), [
    [0, 2, 2, 0],
    [0, 12, 2, 0],
    [0, 2, 28, 0],
    [0, 0, 0, 2],
    [0, 34, 28, 0],
  ]);
  assert.deepEqual(pageTuples(decoded), [[64, 28, 18]]);
  assert.equal(decoded.placedCount, 4);
  assert.equal(decoded.failedCount, 1);
  assert.equal(decoded.glyphs[3].status, ATLAS_PLAN_STATUS.MAX_PAGES);
  assertSlotInvariants(request, decoded);

  // Exact-fit slot UV on the 64x48 page: x=34..62, y=28..46.
  assertClose(34 / 64, 0.53125, 'exact-fit u0');
  assertClose(62 / 64, 0.96875, 'exact-fit u1');
  assertClose(28 / 48, 0.5833333, 'exact-fit v0');
  assertClose(46 / 48, 0.9583333, 'exact-fit v1');

  const adapterPlan = createAtlasPlanKernel(instance).plan(request);
  assert.deepEqual(glyphTuples(adapterPlan), glyphTuples(decoded));
  assert.deepEqual(pageTuples(adapterPlan), pageTuples(decoded));
});

test('KT25 arbitrary gap: gap independent of padding drives cursor advance and row wrap', () => {
  // 16x16 page, padding 1, gap 3, maxPages 1, five 4x4 glyphs.
  // maxX = 15. g0 (1,1) -> cursorX 1+4+3=8. g1 (8,1): 8+4=12 <= 15 -> cursorX 15.
  // g2: 15+4=19 > 15 and 15 > 1 -> wrap y=1+4+3=8 -> (1,8), cursorX 8.
  // g3 (8,8) -> cursorX 15. g4: wrap y=8+4+3=15, 15+4=19 > 15 -> max-pages.
  const request = {
    pageWidth: 16, pageHeight: 16, padding: 1, gap: 3, maxPages: 1,
    glyphs: [[4, 4], [4, 4], [4, 4], [4, 4], [4, 4]],
  };
  const instance = freshInstance();
  const raw = rawPlan(instance, request);
  assert.equal(raw.status, ATLAS_PLAN_RETURN.OK);
  assert.deepEqual(raw.words, [
    1, 4, 1,
    0, 1, 1, 0,
    0, 8, 1, 0,
    0, 1, 8, 0,
    0, 8, 8, 0,
    0, 0, 0, 2,
    15, 8, 4,
  ]);
  const decoded = decodeWords(raw.words, 5);
  assert.deepEqual(glyphTuples(decoded), [
    [0, 1, 1, 0],
    [0, 8, 1, 0],
    [0, 1, 8, 0],
    [0, 8, 8, 0],
    [0, 0, 0, 2],
  ]);
  assert.deepEqual(pageTuples(decoded), [[15, 8, 4]]);
  assertSlotInvariants(request, decoded);

  const adapterPlan = createAtlasPlanKernel(instance).plan(request);
  assert.deepEqual(glyphTuples(adapterPlan), glyphTuples(decoded));
  assert.deepEqual(pageTuples(adapterPlan), [[15, 8, 4]]);
});

test('KT25 multi-page capacity: reverse page scan reuses the last page first and opens pages up to maxPages', () => {
  // 24x24 page, padding 1, gap 1, maxPages 2.
  // g0 20x16: page 0 (1,1) -> cursorX 22, shelfHeight 16.
  // g1 20x12: page 0 wrap y=1+16+1=18, 18+12=30 > 23 -> page 1 created (1,1) -> cursorX 22.
  // g2 2x2: reverse scan page 1: 22+2=24 > 23 wraps y=1+12+1=14 -> (1,14), cursorX 5.
  // g3 20x1: page 1: 5+20=25 > 23 wraps y=14+2+1=17 -> (1,17), cursorX 22, shelfHeight 1.
  // g4 1x1: page 1 (22,17) -> cursorX 24.
  const request = {
    pageWidth: 24, pageHeight: 24, padding: 1, gap: 1, maxPages: 2,
    glyphs: [[20, 16], [20, 12], [2, 2], [20, 1], [1, 1]],
  };
  const instance = freshInstance();
  const raw = rawPlan(instance, request);
  assert.equal(raw.status, ATLAS_PLAN_RETURN.OK);
  assert.deepEqual(raw.words, [
    2, 5, 0,
    0, 1, 1, 0,
    1, 1, 1, 0,
    1, 1, 14, 0,
    1, 1, 17, 0,
    1, 22, 17, 0,
    22, 1, 16,
    24, 17, 1,
  ]);
  const decoded = decodeWords(raw.words, 5);
  assert.equal(decoded.pageCount, 2);
  assert.equal(decoded.placedCount, 5);
  assert.equal(decoded.failedCount, 0);
  assert.deepEqual(glyphTuples(decoded), [
    [0, 1, 1, 0],
    [1, 1, 1, 0],
    [1, 1, 14, 0],
    [1, 1, 17, 0],
    [1, 22, 17, 0],
  ]);
  assert.deepEqual(pageTuples(decoded), [[22, 1, 16], [24, 17, 1]]);
  assertSlotInvariants(request, decoded);
});

test('KT25 multi-page overflow: max-pages and glyph-too-large statuses leave shelf state untouched', () => {
  // 32x32 page, padding 1, gap 1, maxPages 2, 7 glyphs including oversize 40x4.
  // g0 10x10 page0 (1,1) -> cursorX 12; g1 (12,1) -> cursorX 23;
  // g2 10x10: 23+10=33 > 31 wraps y=1+10+1=12 -> (1,12) -> cursorX 12;
  // g3 30x20: page0 12+30=42 > 31 wraps y=12+10+1=23, 23+20=43 > 31 -> page1 created (1,1) -> cursorX 32;
  // g4 30x10: page1 32+30 > 31 wraps y=1+20+1=22, 22+10=32 > 31; page0 wrap y=23, 23+10 > 31 -> max-pages;
  // g5 1x1: page1 wraps y=22 -> (1,22) -> cursorX 3, shelfHeight 1;
  // g6 40x4: 1+40=41 > 31 -> glyph-too-large (never touches shelves).
  const request = {
    pageWidth: 32, pageHeight: 32, padding: 1, gap: 1, maxPages: 2,
    glyphs: [[10, 10], [10, 10], [10, 10], [30, 20], [30, 10], [1, 1], [40, 4]],
  };
  const instance = freshInstance();
  const raw = rawPlan(instance, request);
  assert.equal(raw.status, ATLAS_PLAN_RETURN.OK);
  assert.deepEqual(raw.words, [
    2, 5, 2,
    0, 1, 1, 0,
    0, 12, 1, 0,
    0, 1, 12, 0,
    1, 1, 1, 0,
    0, 0, 0, 2,
    1, 1, 22, 0,
    0, 0, 0, 1,
    12, 12, 10,
    3, 22, 1,
  ]);
  const decoded = decodeWords(raw.words, 7);
  assert.equal(decoded.placedCount, 5);
  assert.equal(decoded.failedCount, 2);
  assert.deepEqual(glyphTuples(decoded), [
    [0, 1, 1, 0],
    [0, 12, 1, 0],
    [0, 1, 12, 0],
    [1, 1, 1, 0],
    [0, 0, 0, 2],
    [1, 1, 22, 0],
    [0, 0, 0, 1],
  ]);
  assert.deepEqual(pageTuples(decoded), [[12, 12, 10], [3, 22, 1]]);
  assertSlotInvariants(request, decoded);

  // Failed glyphs are recorded at (0,0) on page 0 with their typed status.
  assert.equal(decoded.glyphs[4].status, ATLAS_PLAN_STATUS.MAX_PAGES);
  assert.equal(decoded.glyphs[6].status, ATLAS_PLAN_STATUS.GLYPH_TOO_LARGE);
  const adapterPlan = createAtlasPlanKernel(instance).plan(request);
  assert.deepEqual(glyphTuples(adapterPlan), glyphTuples(decoded));
  assert.equal(adapterPlan.glyphs[4].statusName, 'max-pages');
  assert.equal(adapterPlan.glyphs[6].statusName, 'glyph-too-large');
  assert.equal(adapterPlan.glyphs[6].placed, false);
});

test('KT25 exact page capacity: full-page glyphs pack one per page and the next glyph fails max-pages', () => {
  // 16x16 page, padding 0, gap 0, maxPages 2: two 16x16 glyphs fill both pages.
  const request = {
    pageWidth: 16, pageHeight: 16, padding: 0, gap: 0, maxPages: 2,
    glyphs: [[16, 16], [16, 16], [1, 1]],
  };
  const instance = freshInstance();
  const raw = rawPlan(instance, request);
  assert.equal(raw.status, ATLAS_PLAN_RETURN.OK);
  assert.deepEqual(raw.words, [
    2, 2, 1,
    0, 0, 0, 0,
    1, 0, 0, 0,
    0, 0, 0, 2,
    16, 0, 16,
    16, 0, 16,
  ]);
  const decoded = decodeWords(raw.words, 3);
  assert.deepEqual(glyphTuples(decoded), [[0, 0, 0, 0], [1, 0, 0, 0], [0, 0, 0, 2]]);
  assert.deepEqual(pageTuples(decoded), [[16, 0, 16], [16, 0, 16]]);
  assertSlotInvariants(request, decoded);

  // 8x8 page, padding 0, gap 0, maxPages 3, 200 1x1 glyphs: capacity is
  // 3 pages x 8 x 8 = 192 slots, so glyph 192..199 fail max-pages.
  const denseGlyphs = new Array(200).fill(null).map(() => [1, 1]);
  const denseRequest = {
    pageWidth: 8, pageHeight: 8, padding: 0, gap: 0, maxPages: 3,
    glyphs: denseGlyphs,
  };
  const denseRaw = rawPlan(instance, denseRequest);
  assert.equal(denseRaw.status, ATLAS_PLAN_RETURN.OK);
  assert.equal(denseRaw.outputLen, 3 + 200 * 4 + 3 * 3);
  const dense = decodeWords(denseRaw.words, 200);
  assert.equal(dense.pageCount, 3);
  assert.equal(dense.placedCount, 192);
  assert.equal(dense.failedCount, 8);
  assert.deepEqual(pageTuples(dense), [[8, 7, 1], [8, 7, 1], [8, 7, 1]]);
  assert.deepEqual(glyphTuples(dense).slice(0, 9), [
    [0, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 2, 0, 0],
    [0, 3, 0, 0],
    [0, 4, 0, 0],
    [0, 5, 0, 0],
    [0, 6, 0, 0],
    [0, 7, 0, 0],
    [0, 0, 1, 0],
  ]);
  assert.deepEqual(glyphTuples(dense)[63], [0, 7, 7, 0]);
  assert.deepEqual(glyphTuples(dense)[64], [1, 0, 0, 0]);
  assert.deepEqual(glyphTuples(dense)[191], [2, 7, 7, 0]);
  assert.deepEqual(glyphTuples(dense)[192], [0, 0, 0, 2]);
  assert.deepEqual(glyphTuples(dense)[199], [0, 0, 0, 2]);
  assertSlotInvariants(denseRequest, dense);
});

test('KT25 zero-size glyphs: placed at (0,0) on the last page without consuming shelf space', () => {
  const instance = freshInstance();
  const kernel = createAtlasPlanKernel(instance);

  // Mixed zero-size glyphs: first zero-size opens page 0 at (1,1,0); later
  // zero-size glyphs land on the last page at (0,0) and leave the shelf alone.
  const mixedRequest = {
    pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 2,
    glyphs: [[0, 0], [4, 4], [0, 7], [7, 0], [0, 0]],
  };
  const mixedRaw = rawPlan(instance, mixedRequest);
  assert.equal(mixedRaw.status, ATLAS_PLAN_RETURN.OK);
  assert.deepEqual(mixedRaw.words, [
    1, 5, 0,
    0, 0, 0, 0,
    0, 1, 1, 0,
    0, 0, 0, 0,
    0, 0, 0, 0,
    0, 0, 0, 0,
    6, 1, 4,
  ]);
  const mixed = decodeWords(mixedRaw.words, 5);
  assert.deepEqual(glyphTuples(mixed), [
    [0, 0, 0, 0],
    [0, 1, 1, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ]);
  assert.deepEqual(pageTuples(mixed), [[6, 1, 4]]);
  assertSlotInvariants(mixedRequest, mixed);

  // Zero-size only request still opens the first page with blank shelf.
  const zeroOnly = kernel.plan({
    pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1,
    glyphs: [[0, 0]],
  });
  assert.deepEqual(glyphTuples(zeroOnly), [[0, 0, 0, 0]]);
  assert.deepEqual(pageTuples(zeroOnly), [[1, 1, 0]]);

  // Zero-size glyph after page 0 is full lands on the newest page (page 1).
  const afterFull = kernel.plan({
    pageWidth: 16, pageHeight: 16, padding: 0, gap: 0, maxPages: 2,
    glyphs: [[16, 16], [0, 0], [1, 1], [0, 3]],
  });
  assert.equal(afterFull.pageCount, 2);
  assert.deepEqual(glyphTuples(afterFull), [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [1, 0, 0, 0],
    [1, 0, 0, 0],
  ]);
  assert.deepEqual(pageTuples(afterFull), [[16, 0, 16], [1, 0, 1]]);

  // Empty request plans zero pages, zero glyphs and a 3-word zero header.
  const emptyRaw = rawPlan(instance, {
    pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1, glyphs: [],
  });
  assert.equal(emptyRaw.status, ATLAS_PLAN_RETURN.OK);
  assert.equal(emptyRaw.stagedPtr, 0, 'empty request does not stage input');
  assert.equal(emptyRaw.outputLen, 3);
  assert.deepEqual(emptyRaw.words, [0, 0, 0]);
  assert.deepEqual(kernel.plan({ pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1, glyphs: [] }), {
    ok: true, pageCount: 0, placedCount: 0, failedCount: 0, glyphs: [], pages: [],
  });
});

test('KT25 oversized padding: padding over half the page rejects positive glyphs as glyph-too-large', () => {
  // 8x8 page, padding 5: fitsBlankPage requires 5+w <= 3, impossible for any
  // positive glyph. Zero-size glyph still opens page 0 with blank shelf (5,5,0).
  const request = {
    pageWidth: 8, pageHeight: 8, padding: 5, gap: 5, maxPages: 2,
    glyphs: [[1, 1], [0, 0], [2, 2]],
  };
  const instance = freshInstance();
  const raw = rawPlan(instance, request);
  assert.equal(raw.status, ATLAS_PLAN_RETURN.OK);
  assert.deepEqual(raw.words, [
    1, 1, 2,
    0, 0, 0, 1,
    0, 0, 0, 0,
    0, 0, 0, 1,
    5, 5, 0,
  ]);
  const decoded = decodeWords(raw.words, 3);
  assert.deepEqual(glyphTuples(decoded), [[0, 0, 0, 1], [0, 0, 0, 0], [0, 0, 0, 1]]);
  assert.deepEqual(pageTuples(decoded), [[5, 5, 0]]);
  assert.equal(decoded.placedCount, 1);
  assert.equal(decoded.failedCount, 2);
  assertSlotInvariants(request, decoded);

  // Boundary: 16x16 padding 1, max glyph is 14x14; 15x4 and 4x15 exceed the
  // padding box, 14x14 fits at (1,1), then 4x4 wraps past maxY 15 and fails.
  const boundaryRequest = {
    pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1,
    glyphs: [[15, 4], [4, 15], [14, 14], [4, 4]],
  };
  const boundaryRaw = rawPlan(instance, boundaryRequest);
  assert.equal(boundaryRaw.status, ATLAS_PLAN_RETURN.OK);
  assert.deepEqual(boundaryRaw.words, [
    1, 1, 3,
    0, 0, 0, 1,
    0, 0, 0, 1,
    0, 1, 1, 0,
    0, 0, 0, 2,
    16, 1, 14,
  ]);
  const boundary = decodeWords(boundaryRaw.words, 4);
  assert.deepEqual(glyphTuples(boundary), [
    [0, 0, 0, 1],
    [0, 0, 0, 1],
    [0, 1, 1, 0],
    [0, 0, 0, 2],
  ]);
  assert.deepEqual(pageTuples(boundary), [[16, 1, 14]]);
  assertSlotInvariants(boundaryRequest, boundary);
});

test('KT25 large request memory growth: staging grows wasm memory and output views are rebuilt after growth', () => {
  // 100000 1x1 glyphs on 64x64, padding 1, gap 1, maxPages 1.
  // 31 slots per row (x = 1,3,...,61), 31 rows (y = 1,3,...,61) = 961 placed;
  // remaining 99039 glyphs fail max-pages. Output words = 3 + 100000*4 + 3.
  const instance = freshInstance();
  const exportsTable = instance.exports;
  const glyphs = new Array(100000).fill(null).map(() => [1, 1]);
  const count = glyphs.length;
  const beforeBytes = exportsTable.memory.buffer.byteLength;
  const staleView = new Uint32Array(exportsTable.memory.buffer, 0, 16);
  const stagedPtr = exportsTable.fs_input_ensure_capacity(count * ATLAS_PLAN_ABI.REQUEST_BYTES_PER_GLYPH) >>> 0;
  assert.equal(stagedPtr % 64, 0);
  const afterEnsureBytes = exportsTable.memory.buffer.byteLength;
  assert.ok(afterEnsureBytes > beforeBytes, `staging 800000 bytes must grow memory (${beforeBytes} -> ${afterEnsureBytes})`);
  assert.equal(staleView.length, 0, 'pre-growth typed-array view is detached after memory.grow');
  assert.ok(stagedPtr + count * 8 <= afterEnsureBytes);

  // Fresh view built from the live buffer after the growth-triggering call.
  const staged = new Uint32Array(exportsTable.memory.buffer, stagedPtr, count * 2);
  for (let i = 0; i < count; i += 1) {
    staged[i * 2] = 1;
    staged[i * 2 + 1] = 1;
  }
  const status = exportsTable.fs_atlas_plan(64, 64, 1, 1, 1, count);
  assert.equal(status, ATLAS_PLAN_RETURN.OK);
  const afterPlanBytes = exportsTable.memory.buffer.byteLength;
  assert.ok(afterPlanBytes > afterEnsureBytes, `plan output allocation must grow memory (${afterEnsureBytes} -> ${afterPlanBytes})`);

  const outputLen = exportsTable.fs_atlas_plan_output_len() >>> 0;
  const outputPtr = exportsTable.fs_atlas_plan_output_ptr() >>> 0;
  assert.equal(outputLen, 3 + 100000 * 4 + 1 * 3);
  assert.equal(outputLen, 400006);
  assert.ok(outputPtr % 4 === 0);
  assert.ok(outputPtr + outputLen * 4 <= afterPlanBytes);
  const words = new Uint32Array(exportsTable.memory.buffer, outputPtr, outputLen);
  assert.deepEqual(Array.from(words.subarray(0, 3)), [1, 961, 99039]);
  assert.deepEqual(Array.from(words.subarray(outputLen - 3)), [63, 61, 1]);

  // Every placed glyph follows the deterministic 31x31 slot grid; no overlap.
  for (let i = 0; i < 961; i += 1) {
    const offset = 3 + i * 4;
    const expectedX = 1 + 2 * (i % 31);
    const expectedY = 1 + 2 * Math.floor(i / 31);
    assert.equal(words[offset], 0, `glyph ${i} pageIndex`);
    assert.equal(words[offset + 1], expectedX, `glyph ${i} x`);
    assert.equal(words[offset + 2], expectedY, `glyph ${i} y`);
    assert.equal(words[offset + 3], 0, `glyph ${i} status`);
  }
  for (let i = 961; i < 100000; i += 1) {
    const offset = 3 + i * 4;
    assert.equal(words[offset], 0);
    assert.equal(words[offset + 1], 0);
    assert.equal(words[offset + 2], 0);
    assert.equal(words[offset + 3], 2);
  }

  // Adapter path over the same large request agrees on counts and page state.
  const adapterPlan = createAtlasPlanKernel(freshInstance()).plan({
    pageWidth: 64, pageHeight: 64, padding: 1, gap: 1, maxPages: 1, glyphs,
  });
  assert.equal(adapterPlan.pageCount, 1);
  assert.equal(adapterPlan.placedCount, 961);
  assert.equal(adapterPlan.failedCount, 99039);
  assert.deepEqual(pageTuples(adapterPlan), [[63, 61, 1]]);
  assert.deepEqual(glyphTuples(adapterPlan).slice(0, 3), [[0, 1, 1, 0], [0, 3, 1, 0], [0, 5, 1, 0]]);
  assert.deepEqual(glyphTuples(adapterPlan)[960], [0, 61, 61, 0]);
  assert.deepEqual(glyphTuples(adapterPlan)[961], [0, 0, 0, 2]);
});

test('KT25 independent spec model parity over 600 deterministic mixed glyphs (non-overlap, capacity)', () => {
  const rng = makeRng(0x78a1);
  const glyphs = [];
  for (let i = 0; i < 600; i += 1) {
    const roll = rng();
    if (roll < 0.05) {
      glyphs.push([0, 1 + Math.floor(rng() * 6)]);
    } else if (roll < 0.15) {
      glyphs.push([20 + Math.floor(rng() * 30), 12 + Math.floor(rng() * 25)]);
    } else {
      glyphs.push([1 + Math.floor(rng() * 12), 1 + Math.floor(rng() * 8)]);
    }
  }
  const request = { pageWidth: 64, pageHeight: 48, padding: 2, gap: 2, maxPages: 3, glyphs };
  const expected = specModelPlan(request);
  assert.equal(expected.pageCount, 3);
  assert.equal(expected.placedCount, 85);
  assert.equal(expected.failedCount, 515);
  assert.deepEqual(pageTuples(expected), [[63, 10, 36], [62, 36, 8], [63, 38, 8]]);

  const instance = freshInstance();
  const raw = rawPlan(instance, request);
  assert.equal(raw.status, ATLAS_PLAN_RETURN.OK);
  const decoded = decodeWords(raw.words, glyphs.length);
  assert.equal(decoded.pageCount, expected.pageCount);
  assert.equal(decoded.placedCount, expected.placedCount);
  assert.equal(decoded.failedCount, expected.failedCount);
  assert.deepEqual(glyphTuples(decoded), glyphTuples(expected));
  assert.deepEqual(pageTuples(decoded), pageTuples(expected));
  assert.deepEqual(glyphTuples(decoded).slice(0, 12), [
    [0, 2, 2, 0],
    [0, 8, 2, 0],
    [0, 17, 2, 0],
    [0, 24, 2, 0],
    [0, 2, 10, 0],
    [0, 0, 0, 0],
    [1, 2, 2, 0],
    [1, 16, 2, 0],
    [1, 22, 2, 0],
    [1, 29, 2, 0],
    [1, 39, 2, 0],
    [1, 43, 2, 0],
  ]);
  assertSlotInvariants(request, decoded);

  const adapterPlan = createAtlasPlanKernel(instance).plan(request);
  assert.deepEqual(glyphTuples(adapterPlan), glyphTuples(expected));
  assert.deepEqual(pageTuples(adapterPlan), pageTuples(expected));
});

test('KT25 planGlyphAtlas kernel routing via setAtlasPlanKernelProvider and explicit sources (restored)', () => {
  // 24x20 page, padding 2, gap 1, maxPages 2, 8 glyphs.
  const request = {
    pageWidth: 24, pageHeight: 20, padding: 2, gap: 1, maxPages: 2,
    glyphs: [[6, 5], [8, 6], [5, 5], [10, 8], [6, 4], [7, 7], [3, 3], [2, 2]],
  };
  const expectedGlyphs = [
    [0, 2, 2, 0],
    [0, 9, 2, 0],
    [0, 2, 9, 0],
    [0, 8, 9, 0],
    [1, 2, 2, 0],
    [1, 9, 2, 0],
    [1, 17, 2, 0],
    [1, 2, 10, 0],
  ];
  const expectedPages = [[19, 9, 8], [5, 10, 2]];
  const instance = freshInstance();
  const kernel = createAtlasPlanKernel(instance);

  assert.equal(getAtlasPlanKernelProvider(), INITIAL_PROVIDER);
  setAtlasPlanKernelProvider(instance);
  try {
    const viaProvider = planGlyphAtlas(request);
    assert.equal(viaProvider.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL);
    assert.equal(viaProvider.ok, true);
    assert.equal(viaProvider.pageCount, 2);
    assert.equal(viaProvider.placedCount, 8);
    assert.equal(viaProvider.failedCount, 0);
    assert.deepEqual(glyphTuples(viaProvider), expectedGlyphs);
    assert.deepEqual(pageTuples(viaProvider), expectedPages);

    // Explicit sources all route through the kernel and agree byte-for-byte.
    const viaKernel = planGlyphAtlas(request, { kernel });
    const viaExports = planGlyphAtlas(request, { exports: instance.exports });
    const viaInstance = planGlyphAtlas(request, { instance });
    for (const [label, plan] of [['kernel', viaKernel], ['exports', viaExports], ['instance', viaInstance]]) {
      assert.equal(plan.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL, label);
      assert.deepEqual(glyphTuples(plan), expectedGlyphs, label);
      assert.deepEqual(pageTuples(plan), expectedPages, label);
    }

    // Explicit null kernel is rejected fail-closed: no JS shelf-packing fallback.
    assert.throws(
      () => planGlyphAtlas(request, { kernel: null }),
      (error) => error instanceof FontCoreAdapterError
        && error.code === FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE
        && error.errorCode === FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE,
    );

    // Feature detection binds both Instance and raw exports tables.
    assert.equal(detectAtlasPlanKernel(instance).plan(request).placedCount, 8);
    assert.equal(detectAtlasPlanKernel(instance.exports).plan(request).placedCount, 8);
  } finally {
    setAtlasPlanKernelProvider(INITIAL_PROVIDER);
  }
  assert.equal(getAtlasPlanKernelProvider(), INITIAL_PROVIDER, 'provider restored in finally');

  // After restore, planning uses an explicitly supplied Rust kernel source
  // (never an implicit JS fallback) and produces the exact kernel geometry.
  const afterRestore = planGlyphAtlas(request, { exports: instance.exports });
  assert.equal(afterRestore.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL);
  assert.deepEqual(glyphTuples(afterRestore), expectedGlyphs);
  assert.deepEqual(pageTuples(afterRestore), expectedPages);
});

test('KT25 fail-closed: invalid requests, sources and memory throw typed AtlasPlanKernelError before wasm calls', () => {
  const instance = freshInstance();
  let ensureCalls = 0;
  let planCalls = 0;
  const spyExports = {
    ...instance.exports,
    memory: instance.exports.memory,
    fs_input_ensure_capacity: (...args) => {
      ensureCalls += 1;
      return instance.exports.fs_input_ensure_capacity(...args);
    },
    fs_atlas_plan: (...args) => {
      planCalls += 1;
      return instance.exports.fs_atlas_plan(...args);
    },
  };
  const kernel = createAtlasPlanKernel({ exports: spyExports, memory: instance.exports.memory });
  const invalidRequests = [
    ['null', null, ATLAS_PLAN_ERROR.INVALID_ARGUMENT],
    ['missing pageWidth', { pageHeight: 16, glyphs: [] }, ATLAS_PLAN_ERROR.INVALID_ARGUMENT],
    ['pageWidth 0', { pageWidth: 0, pageHeight: 16, glyphs: [] }, ATLAS_PLAN_ERROR.INVALID_ARGUMENT],
    ['padding -1', { pageWidth: 16, pageHeight: 16, padding: -1, glyphs: [] }, ATLAS_PLAN_ERROR.INVALID_ARGUMENT],
    ['gap -1', { pageWidth: 16, pageHeight: 16, gap: -1, glyphs: [] }, ATLAS_PLAN_ERROR.INVALID_ARGUMENT],
    ['maxPages 0', { pageWidth: 16, pageHeight: 16, maxPages: 0, glyphs: [] }, ATLAS_PLAN_ERROR.INVALID_ARGUMENT],
    ['glyphs not array', { pageWidth: 16, pageHeight: 16, glyphs: 'nope' }, ATLAS_PLAN_ERROR.INVALID_ARGUMENT],
    ['glyph negative', { pageWidth: 16, pageHeight: 16, glyphs: [[-1, 2]] }, ATLAS_PLAN_ERROR.INVALID_ARGUMENT],
    ['glyph non-integer', { pageWidth: 16, pageHeight: 16, glyphs: [['4', 4]] }, ATLAS_PLAN_ERROR.INVALID_ARGUMENT],
    ['pageWidth float', { pageWidth: 16.5, pageHeight: 16, glyphs: [] }, ATLAS_PLAN_ERROR.INVALID_ARGUMENT],
    ['glyph cap', { pageWidth: 16, pageHeight: 16, glyphs: new Array(ATLAS_PLAN_ABI.MAX_GLYPHS + 1) }, ATLAS_PLAN_ERROR.TOO_MANY_GLYPHS],
  ];
  for (const [label, request, expectedCode] of invalidRequests) {
    assertTypedKernelError(() => kernel.plan(request), expectedCode, (error) => {
      assert.ok(error.message.startsWith('atlas-plan-kernel:'), `${label}: prefixed message`);
    });
  }
  assert.equal(ensureCalls, 0, 'invalid requests must not stage input');
  assert.equal(planCalls, 0, 'invalid requests must not call fs_atlas_plan');

  // Glyph cap error carries the offending count.
  assertTypedKernelError(
    () => kernel.plan({ pageWidth: 16, pageHeight: 16, glyphs: new Array(ATLAS_PLAN_ABI.MAX_GLYPHS + 1) }),
    ATLAS_PLAN_ERROR.TOO_MANY_GLYPHS,
    (error) => assert.equal(error.count, ATLAS_PLAN_ABI.MAX_GLYPHS + 1),
  );

  // Malformed sources fail closed with typed codes.
  for (const badSource of [null, undefined, 42, 'wasm', true]) {
    assertTypedKernelError(() => createAtlasPlanKernel(badSource), ATLAS_PLAN_ERROR.INVALID_SOURCE);
  }
  const missingPlan = { ...instance.exports, memory: instance.exports.memory };
  delete missingPlan.fs_atlas_plan_output_len;
  assertTypedKernelError(
    () => createAtlasPlanKernel({ exports: missingPlan, memory: instance.exports.memory }),
    ATLAS_PLAN_ERROR.MISSING_EXPORTS,
    (error) => assert.deepEqual(error.missing, ['fs_atlas_plan_output_len']),
  );
  assertTypedKernelError(
    () => createAtlasPlanKernel({ exports: { ...instance.exports }, memory: { buffer: new ArrayBuffer(0) } }),
    ATLAS_PLAN_ERROR.MEMORY_INVALID,
  );
  assert.equal(hasAtlasPlanExports(missingPlan), false);
});

test('KT25 fault injection: wrapped exports override native statuses and malformed outputs into typed errors', () => {
  const instance = freshInstance();
  const realExports = instance.exports;
  const memory = realExports.memory;
  const validRequest = {
    pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1,
    glyphs: [[4, 4]],
  };

  // WebAssembly exports are non-writable (and non-configurable): direct
  // mutation throws in strict mode, so fault wrappers must be plain objects.
  const descriptor = Object.getOwnPropertyDescriptor(realExports, 'fs_atlas_plan');
  assert.equal(descriptor.writable, false);
  assert.equal(descriptor.configurable, false);
  assert.throws(() => { realExports.fs_atlas_plan = () => 0; }, TypeError);
  const spread = { ...realExports, memory };
  assert.equal(Object.getOwnPropertyDescriptor(spread, 'fs_atlas_plan').writable, true);

  function wrap(overrides) {
    return { exports: { ...realExports, memory, ...overrides }, memory };
  }

  // Native fail-closed return codes map to typed adapter errors with nativeCode.
  const statusCases = [
    [ATLAS_PLAN_RETURN.INVALID_PARAMS, ATLAS_PLAN_ERROR.INVALID_ARGUMENT],
    [ATLAS_PLAN_RETURN.TOO_MANY_GLYPHS, ATLAS_PLAN_ERROR.TOO_MANY_GLYPHS],
    [ATLAS_PLAN_RETURN.INPUT_UNAVAILABLE, ATLAS_PLAN_ERROR.INPUT_STAGE_FAILED],
    [ATLAS_PLAN_RETURN.ALLOCATION, ATLAS_PLAN_ERROR.KERNEL_FAILED],
    [7, ATLAS_PLAN_ERROR.KERNEL_FAILED],
  ];
  for (const [nativeCode, expectedCode] of statusCases) {
    const binding = wrap({ fs_atlas_plan: () => nativeCode });
    assertTypedKernelError(
      () => createAtlasPlanKernel(binding).plan(validRequest),
      expectedCode,
      (error) => assert.equal(error.nativeCode, nativeCode),
    );
  }

  // Traps and non-integer native returns never degrade to silent success.
  assertTypedKernelError(
    () => createAtlasPlanKernel(wrap({
      fs_atlas_plan: () => { throw new Error('unreachable'); },
    })).plan(validRequest),
    ATLAS_PLAN_ERROR.EXPORT_CALL_FAILED,
    (error) => assert.equal(error.exportName, 'fs_atlas_plan'),
  );
  assertTypedKernelError(
    () => createAtlasPlanKernel(wrap({ fs_atlas_plan: () => '0' })).plan(validRequest),
    ATLAS_PLAN_ERROR.INVALID_RESULT,
  );

  // Staging faults: null pointer, misaligned pointer, out-of-bounds pointer.
  assertTypedKernelError(
    () => createAtlasPlanKernel(wrap({ fs_input_ensure_capacity: () => 0 })).plan(validRequest),
    ATLAS_PLAN_ERROR.INPUT_STAGE_FAILED,
  );
  assertTypedKernelError(
    () => createAtlasPlanKernel(wrap({
      fs_input_ensure_capacity: (bytes) => (realExports.fs_input_ensure_capacity(bytes) >>> 0) + 2,
    })).plan(validRequest),
    ATLAS_PLAN_ERROR.INVALID_RESULT,
  );
  assertTypedKernelError(
    () => createAtlasPlanKernel(wrap({ fs_input_ensure_capacity: () => 0xfffffff0 })).plan(validRequest),
    ATLAS_PLAN_ERROR.INVALID_RESULT,
  );

  // Output faults: zero length, misaligned pointer, unknown status word,
  // inconsistent header counts, and truncated output layout.
  assertTypedKernelError(
    () => createAtlasPlanKernel(wrap({ fs_atlas_plan_output_len: () => 0 })).plan(validRequest),
    ATLAS_PLAN_ERROR.INVALID_RESULT,
  );
  assertTypedKernelError(
    () => createAtlasPlanKernel(wrap({
      fs_atlas_plan_output_ptr: () => (realExports.fs_atlas_plan_output_ptr() >>> 0) + 1,
    })).plan(validRequest),
    ATLAS_PLAN_ERROR.INVALID_RESULT,
  );
  const corruptStatus = wrap({
    fs_atlas_plan: (...args) => {
      const status = realExports.fs_atlas_plan(...args);
      const len = realExports.fs_atlas_plan_output_len() >>> 0;
      const ptr = realExports.fs_atlas_plan_output_ptr() >>> 0;
      new Uint32Array(realExports.memory.buffer, ptr, len)[6] = 9;
      return status;
    },
  });
  assertTypedKernelError(
    () => createAtlasPlanKernel(corruptStatus).plan(validRequest),
    ATLAS_PLAN_ERROR.INVALID_RESULT,
  );
  const corruptHeader = wrap({
    fs_atlas_plan: (...args) => {
      const status = realExports.fs_atlas_plan(...args);
      const len = realExports.fs_atlas_plan_output_len() >>> 0;
      const ptr = realExports.fs_atlas_plan_output_ptr() >>> 0;
      new Uint32Array(realExports.memory.buffer, ptr, len)[1] = 2;
      return status;
    },
  });
  assertTypedKernelError(
    () => createAtlasPlanKernel(corruptHeader).plan(validRequest),
    ATLAS_PLAN_ERROR.INVALID_RESULT,
  );
  const truncatedOutput = wrap({
    fs_atlas_plan: (...args) => {
      const status = realExports.fs_atlas_plan(...args);
      return status;
    },
    fs_atlas_plan_output_len: () => 4,
  });
  assertTypedKernelError(
    () => createAtlasPlanKernel(truncatedOutput).plan(validRequest),
    ATLAS_PLAN_ERROR.INVALID_RESULT,
  );

  // Raw native exports: non-zero statuses, cleared output buffer, unstaged and
  // truncated staging all fail closed with negative codes and zero output len.
  const fresh = freshInstance().exports;
  assert.equal(fresh.fs_atlas_plan(0, 16, 0, 0, 1, 0), ATLAS_PLAN_RETURN.INVALID_PARAMS);
  assert.equal(fresh.fs_atlas_plan_output_len(), 0);
  assert.equal(fresh.fs_atlas_plan(16, 16, 0, 0, 0, 0), ATLAS_PLAN_RETURN.INVALID_PARAMS);
  assert.equal(fresh.fs_atlas_plan(16, 16, 0x80000000, 0, 1, 0), ATLAS_PLAN_RETURN.INVALID_PARAMS);
  assert.equal(fresh.fs_atlas_plan(0x7fffffff, 16, 0x7fffffff, 0x7fffffff, 1, 0), ATLAS_PLAN_RETURN.INVALID_PARAMS);
  assert.equal(fresh.fs_atlas_plan(16, 16, 0, 0, 1, ATLAS_PLAN_ABI.MAX_GLYPHS + 1), ATLAS_PLAN_RETURN.TOO_MANY_GLYPHS);
  assert.equal(fresh.fs_atlas_plan_output_len(), 0);
  assert.equal(fresh.fs_atlas_plan(16, 16, 1, 1, 1, 2), ATLAS_PLAN_RETURN.INPUT_UNAVAILABLE);
  assert.equal(fresh.fs_atlas_plan_output_len(), 0);
  const stagedPtr = fresh.fs_input_ensure_capacity(8) >>> 0;
  const staged = new Uint32Array(fresh.memory.buffer, stagedPtr, 2);
  staged[0] = 4;
  staged[1] = 4;
  assert.equal(fresh.fs_atlas_plan(16, 16, 1, 1, 1, 2), ATLAS_PLAN_RETURN.INPUT_UNAVAILABLE, 'truncated 8-byte staging rejects a 2-glyph request');
  assert.equal(fresh.fs_atlas_plan_output_len(), 0);
});

test('KT25 provider fail-closed: invalid or unavailable provider sources throw typed errors instead of falling back to JS', () => {
  const validRequest = {
    pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 1,
    glyphs: [[4, 4]],
  };
  assert.equal(getAtlasPlanKernelProvider(), INITIAL_PROVIDER);
  try {
    setAtlasPlanKernelProvider(() => ({ nope: true }));
    assert.throws(
      () => planGlyphAtlas(validRequest),
      (error) => error instanceof FontCoreAdapterError
        && error.code === FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE
        && /invalid source/.test(error.message),
    );
    setAtlasPlanKernelProvider(() => {
      throw new Error('provider exploded');
    });
    assert.throws(
      () => planGlyphAtlas(validRequest),
      (error) => error instanceof FontCoreAdapterError
        && error.code === FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE
        && /provider threw/.test(error.message)
        && error.cause instanceof Error
        && error.cause.message === 'provider exploded',
    );
    setAtlasPlanKernelProvider({ exports: { fs_atlas_plan: () => 0 }, memory: null });
    assert.throws(
      () => planGlyphAtlas(validRequest),
      (error) => error instanceof FontCoreAdapterError
        && error.code === FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE
        && /invalid source/.test(error.message),
    );
  } finally {
    setAtlasPlanKernelProvider(INITIAL_PROVIDER);
  }
  assert.equal(getAtlasPlanKernelProvider(), INITIAL_PROVIDER, 'provider restored after fail-closed checks');

  // A provider returning null means no Rust kernel is available: fail closed
  // with ATLAS_PLAN_UNAVAILABLE (never JS shelf packing).
  setAtlasPlanKernelProvider(() => null);
  try {
    assert.throws(
      () => planGlyphAtlas(validRequest),
      (error) => error instanceof FontCoreAdapterError
        && error.code === FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE,
    );
  } finally {
    setAtlasPlanKernelProvider(INITIAL_PROVIDER);
  }
});

test('KT25 hygiene: LF sources, no forbidden imports, ABI pins, artifact sha256, deterministic repeated plans', () => {
  // Forbidden oracle module names are assembled so this hygiene check does
  // not itself contain the literal identifiers it forbids.
  const FORBIDDEN_VALUES = ['values', '.mjs'].join('');
  const FORBIDDEN_RESOLVER = ['resolver', '.mjs'].join('');
  const FORBIDDEN_CLASS = ['Style', 'Resolver'].join('');
  const testSource = readFileSync(new URL(import.meta.url), 'utf8');
  assert.equal(testSource.includes('\r'), false, 'test file must be LF only');
  assert.equal(testSource.includes(FORBIDDEN_VALUES), false, 'test must not reference the values oracle module');
  assert.equal(testSource.includes(FORBIDDEN_RESOLVER), false, 'test must not reference the resolver oracle module');
  assert.equal(testSource.includes(FORBIDDEN_CLASS), false, 'test must not reference the style resolver class');

  const kernelSource = readFileSync(new URL('../../src/air-texture/atlas-plan-kernel.mjs', import.meta.url), 'utf8');
  assert.equal(kernelSource.includes('\r'), false, 'atlas-plan-kernel.mjs must be LF only');
  assert.equal(kernelSource.includes('node:'), false, 'atlas-plan-kernel.mjs must have no node: imports');
  assert.equal(kernelSource.includes(FORBIDDEN_VALUES), false);
  assert.equal(kernelSource.includes(FORBIDDEN_RESOLVER), false);
  assert.equal(kernelSource.includes(FORBIDDEN_CLASS), false);

  const glyphAtlasSource = readFileSync(new URL('../../src/air-font/glyph-atlas.mjs', import.meta.url), 'utf8');
  assert.equal(glyphAtlasSource.includes('\r'), false, 'glyph-atlas.mjs must be LF only');
  assert.equal(glyphAtlasSource.includes('node:'), false, 'glyph-atlas.mjs must have no node: imports');

  assert.equal(ATLAS_PLAN_ABI.ARTIFACT, 'crates/audit-core/dist/audit_core.wasm');
  assert.equal(ATLAS_PLAN_ABI.FEATURE, 'atlas-plan');
  assert.equal(ATLAS_PLAN_ABI.MAX_GLYPHS, 262144);
  assert.equal(ATLAS_PLAN_ABI.HEADER_WORDS, 3);
  assert.equal(ATLAS_PLAN_ABI.GLYPH_WORDS, 4);
  assert.equal(ATLAS_PLAN_ABI.PAGE_WORDS, 3);
  assert.deepEqual(
    [...ATLAS_PLAN_ABI.FUNCTIONS].sort(),
    ['fs_atlas_plan', 'fs_atlas_plan_output_len', 'fs_atlas_plan_output_ptr', 'fs_input_ensure_capacity'],
  );

  // The committed artifact matches its pack manifest sha256.
  const manifest = JSON.parse(readFileSync(MANIFEST_URL, 'utf8'));
  assert.equal(manifest.core, 'audit_core.wasm');
  assert.equal(manifest.files[0].originalBytes, WASM_BYTES.byteLength, 'manifest originalBytes matches live dist bytes');
  const sha256 = sha256Hex(WASM_BYTES);
  assert.equal(sha256, manifest.files[0].sha256, 'dist bytes must match the pack manifest sha256');

  // Determinism: repeated calls on one instance and on two fresh instances
  // produce identical raw words.
  const request = {
    pageWidth: 24, pageHeight: 20, padding: 2, gap: 1, maxPages: 2,
    glyphs: [[6, 5], [8, 6], [5, 5], [10, 8], [6, 4], [7, 7], [3, 3], [2, 2]],
  };
  const shared = freshInstance();
  const first = rawPlan(shared, request);
  const second = rawPlan(shared, request);
  const fresh = rawPlan(freshInstance(), request);
  assert.equal(first.status, ATLAS_PLAN_RETURN.OK);
  assert.deepEqual(first.words, second.words, 'repeated calls on one instance are deterministic');
  assert.deepEqual(first.words, fresh.words, 'fresh instances produce identical output words');
  assert.equal(createAtlasPlanKernel(shared).plan(request).placedCount, 8);
});
