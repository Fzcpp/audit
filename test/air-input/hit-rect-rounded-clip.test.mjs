/**
 * KT16 kernel-only verification: hit kernel rectangle / rounded-rect and
 * clip-exclusion hit testing on the committed unified core artifact
 * `crates/audit-core/dist/audit_core.wasm` (core ABI 5, caps 0x7ffffffe,
 * `air_hit_*` namespace ABI 1).
 *
 * Every case exercises the production adapter (`createHitCoreAdapter`) and/or
 * direct `air_hit_*` wasm exports with explicit ptr/len memory staging. No JS
 * style value/resolver module or JS hit oracle is imported; expected numbers
 * are computed from CSS Backgrounds 3 / half-open rect semantics and pinned as
 * literals with f32 tolerance.
 *
 * Coverage map:
 *  1. dist artifact contract: 0 imports, 291 exports, abi 5 / hit abi 1,
 *     caps 0x7ffffffe with CAP_HIT_TEST, non-writable wasm export table.
 *  2. Half-open rect containment on f32-rounded layout boxes (left/top
 *     inclusive, right/bottom exclusive).
 *  3. Multi-rect boxes and first-clip adoption (`boxesFromRaw` contract).
 *  4. Circular rounded-rect ellipse boundary on all four corners.
 *  5. Four distinct corner radii (TL 30 / TR 10 / BR 20 / BL sharp 0).
 *  6. CSS Backgrounds 3 §5.1 global overlap scaling (f = 50/70 = 5/7).
 *  7. clipRect exclusion: plain, transformed AABB, nested intersection,
 *     disjoint clip, plus overflow/containing-block escape rules.
 *  8. Rounded corners combined with clipRect and transforms.
 *  9. StyleRecord v2 rev0/rev1 square radius words 101..104 through the
 *     packer + kernel, including overlap scaling and word round-trip.
 * 10. Direct wasm export calls (ptr/len staging, result row/pointer reads,
 *     view refresh after memory growth, collectAll ordering, path rows).
 * 11. Fail-closed typed statuses and adapter fault injection (non-writable
 *     export table wrapped with a plain overridable exports object).
 * 12. Hygiene: source-level checks on the production hit modules and the
 *     test file itself.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  createHitCoreAdapter,
  validateHitCore,
  HIT_CORE_ADAPTER_ERROR,
  HIT_CORE_STATUS,
  HIT_CORE_ABI_VERSION_V5,
  HIT_CORE_KNOWN_CAPABILITIES_V5,
  HIT_CORE_CAPABILITY_HIT_TEST,
  HIT_CORE_REQUIRED_EXPORTS,
  HIT_KERNEL_ABI_VERSION,
} from '../../src/air-input/hit-core-adapter.mjs';
import { packHit1 } from '../../src/air-input/hit1-pack.mjs';
import { createAirInputBridge } from '../../src/air-input/bridge.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '..', '..');
const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const WASM_BYTES = readFileSync(WASM_URL);
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);
const CORE = loadCoreWasm({ bytes: WASM_BYTES, abi: 5 });

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(value) {
  f32Scratch[0] = Math.fround(value);
  return u32Scratch[0] >>> 0;
}
function f32Value(bits) {
  u32Scratch[0] = bits >>> 0;
  return f32Scratch[0];
}

function close(actual, expected, eps = 1e-4) {
  return typeof actual === 'number' && typeof expected === 'number'
    && Number.isFinite(actual) && Math.abs(actual - expected) <= eps;
}

function el(id, rect, style = null, children = []) {
  const node = { nodeType: 1, tagName: 'DIV', id, childNodes: children, _rect: rect };
  if (style) node.style = style;
  return node;
}
function doc(children) {
  return { nodeType: 9, childNodes: children };
}
function layoutOf(node) {
  return node && node._rect ? node._rect : null;
}

function newAdapter() {
  return createHitCoreAdapter({ core: CORE });
}

function targetIdAt(adapter, document, x, y) {
  const res = adapter.hitTestDocument({ doc: document, x, y, getLayoutOf: layoutOf });
  return res ? res.target.id : null;
}

/** Wrap the real (non-writable) wasm exports in a plain overridable object. */
function wrappedExports(overrides = {}) {
  const real = CORE.exports;
  const wrapped = { memory: real.memory };
  for (const key of Object.keys(real)) {
    if (key === 'memory') continue;
    const value = real[key];
    Object.defineProperty(wrapped, key, {
      value: typeof value === 'function' ? (...args) => value.apply(real, args) : value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(wrapped, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return wrapped;
}

function stageWords(ex, words) {
  const ptr = ex.air_hit_input_ensure(words.length * 4);
  assert.notEqual(ptr, 0, 'air_hit_input_ensure must return a non-null pointer');
  assert.equal(ptr % 4, 0, 'staging pointer must be 4-byte aligned');
  new Uint32Array(ex.memory.buffer, ptr, words.length).set(words);
  return ptr;
}

function readResultRows(ex, handle, countFn, ptrFn) {
  const count = ex[countFn](handle);
  if (count === 0) return { count, ptr: ex[ptrFn](handle), rows: [] };
  const ptr = ex[ptrFn](handle);
  assert.notEqual(ptr, 0, `${ptrFn} must be non-null for count ${count}`);
  assert.equal(ptr % 4, 0, `${ptrFn} pointer must be 4-byte aligned`);
  const rows = Array.from(new Uint32Array(ex.memory.buffer, ptr, count));
  return { count, ptr, rows };
}

// ---------------------------------------------------------------------------
// 1. Committed dist artifact contract
// ---------------------------------------------------------------------------

test('KT16-1 dist artifact: 0 imports, 325 exports (324 fn + 1 memory), core ABI 5 / hit ABI 1, CAP_HIT_TEST', () => {
  assert.deepEqual(WebAssembly.Module.imports(WASM_MODULE), [], 'dist must be self-contained (0 imports)');
  const entries = WebAssembly.Module.exports(WASM_MODULE);
  assert.equal(entries.length, 325, 'dist export count is pinned at 325');
  const kinds = { function: 0, memory: 0, global: 0 };
  for (const entry of entries) kinds[entry.kind] = (kinds[entry.kind] || 0) + 1;
  assert.deepEqual(kinds, { function: 324, memory: 1, global: 0 });

  const ex = CORE.exports;
  assert.equal(ex.air_core_abi_version(), 5);
  assert.equal(ex.air_core_capabilities(), 0x7ffffffe);
  assert.equal(ex.air_hit_abi_version(), 1);
  assert.equal(HIT_CORE_ABI_VERSION_V5, 5);
  assert.equal(HIT_CORE_KNOWN_CAPABILITIES_V5, 0x7ffffffe);
  assert.equal(HIT_CORE_CAPABILITY_HIT_TEST, 0x100);
  assert.equal(HIT_KERNEL_ABI_VERSION, 1);
  assert.ok((CORE.capabilities & 0x100) !== 0, 'CAP_HIT_TEST bit set');

  // Every required hit export (memory + 11 air_hit_* functions) is present.
  assert.equal(HIT_CORE_REQUIRED_EXPORTS.length, 12);
  for (const name of HIT_CORE_REQUIRED_EXPORTS) {
    assert.ok(name in ex, `required export ${name} present`);
  }
  const validated = validateHitCore({ core: CORE });
  assert.equal(validated.abiVersion, 5);
  assert.equal(validated.kernelAbiVersion, 1);
  assert.equal(validated.capabilities, 0x7ffffffe);
  assert.equal(validated.hasHitTest, true);

  // The wasm export table is frozen (non-writable, non-configurable), so
  // fault injection must wrap a plain object instead of mutating it.
  const desc = Object.getOwnPropertyDescriptor(ex, 'air_hit_test');
  assert.equal(desc.writable, false);
  assert.equal(desc.configurable, false);
  assert.equal(desc.enumerable, true);
});

// ---------------------------------------------------------------------------
// 2. Half-open rectangle containment on f32-rounded boxes
// ---------------------------------------------------------------------------

test('KT16-2 hit kernel rect containment is half-open on f32-rounded layout boxes', () => {
  const adapter = newAdapter();
  try {
    // Box (10.1, 20.3, 100.7, 50.9): f32 edges 110.8 and 71.2.
    const p = el('p', { x: 10.1, y: 20.3, width: 100.7, height: 50.9 });
    const d = doc([p]);
    assert.equal(targetIdAt(adapter, d, 10.1, 25), 'p', 'left edge inclusive');
    assert.equal(targetIdAt(adapter, d, 10.099, 25), null, 'left of box misses');
    assert.equal(targetIdAt(adapter, d, 110.7999, 25), 'p', 'interior near right edge hits');
    assert.equal(targetIdAt(adapter, d, 110.8, 25), null, 'right edge is half-open');
    assert.equal(targetIdAt(adapter, d, 20, 20.3), 'p', 'top edge inclusive');
    assert.equal(targetIdAt(adapter, d, 20, 20.299), null, 'above top edge misses');
    assert.equal(targetIdAt(adapter, d, 20, 71.1999), 'p', 'interior near bottom edge hits');
    assert.equal(targetIdAt(adapter, d, 20, 71.2001), null, 'past bottom edge misses');
    assert.equal(targetIdAt(adapter, d, 110.799, 71.199), 'p', 'far interior corner hits');
    assert.equal(targetIdAt(adapter, d, 110.799, 71.201), null, 'outside bottom-right misses');

    // Negative-origin box: origin is inclusive, outside misses.
    const n = el('n', { x: -40, y: -30, width: 50, height: 20 });
    const dn = doc([n]);
    assert.equal(targetIdAt(adapter, dn, -40, -30), 'n', 'negative origin inclusive');
    assert.equal(targetIdAt(adapter, dn, -39.5, -29.5), 'n');
    assert.equal(targetIdAt(adapter, dn, -40.001, -30), null, 'left of negative box misses');
    assert.equal(targetIdAt(adapter, dn, -40, -30.001), null, 'above negative box misses');
    assert.equal(targetIdAt(adapter, dn, 10, -30), null, 'right edge half-open on negative box');

    // Packed wire coordinates round to f32: the box row carries the exact
    // f32 bit patterns of the layout box.
    const packed = packHit1(d, { getLayoutOf: layoutOf });
    const boxOffset = packed.words[11];
    assert.equal(packed.words[boxOffset + 4], f32Bits(10.1));
    assert.equal(packed.words[boxOffset + 5], f32Bits(20.3));
    assert.equal(packed.words[boxOffset + 6], f32Bits(100.7));
    assert.equal(packed.words[boxOffset + 7], f32Bits(50.9));
    assert.ok(close(f32Value(packed.words[boxOffset + 6]), 100.7, 1e-4));
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. Multi-rect boxes and first-clip adoption
// ---------------------------------------------------------------------------

test('KT16-3 multi-rect boxes hit any rect; the first clip-carrying box becomes the node clip', () => {
  const adapter = newAdapter();
  try {
    // Two disjoint rects: any rect containing the point hits the node.
    const m = el('m', [
      { x: 0, y: 0, width: 20, height: 20 },
      { x: 50, y: 0, width: 20, height: 20 },
    ]);
    const dm = doc([m]);
    assert.equal(targetIdAt(adapter, dm, 10, 10), 'm', 'first rect hits');
    assert.equal(targetIdAt(adapter, dm, 60, 10), 'm', 'second rect hits');
    assert.equal(targetIdAt(adapter, dm, 40, 10), null, 'gap between rects misses');
    assert.equal(targetIdAt(adapter, dm, 20, 10), null, 'first rect right edge half-open');
    assert.equal(targetIdAt(adapter, dm, 70, 10), null, 'second rect right edge half-open');

    // Box 0 has no clip; box 1 carries clipRect [0,50)x[0,50), adopted as the
    // node's clip (JS boxesFromRaw contract) and excluding the box-0 area
    // beyond x = 50.
    const c = el('c', [
      { x: 0, y: 0, width: 100, height: 100 },
      { x: 0, y: 0, width: 20, height: 20, clipRect: { x: 0, y: 0, width: 50, height: 50 } },
    ]);
    const dc = doc([c]);
    assert.equal(targetIdAt(adapter, dc, 0, 0), 'c', 'clip origin inclusive');
    assert.equal(targetIdAt(adapter, dc, 25, 10), 'c', 'inside adopted clip hits');
    assert.equal(targetIdAt(adapter, dc, 49.999, 49.999), 'c', 'inside clip near far corner');
    assert.equal(targetIdAt(adapter, dc, 50, 10), null, 'clip right edge half-open');
    assert.equal(targetIdAt(adapter, dc, 25, 50), null, 'clip bottom edge half-open');
    assert.equal(targetIdAt(adapter, dc, 60, 10), null, 'box-0 area beyond adopted clip excluded');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Circular rounded-rect ellipse boundary
// ---------------------------------------------------------------------------

test('KT16-4 rounded-rect corner ellipse: 3-4-5 boundary points and half-open edges (radius 30)', () => {
  const adapter = newAdapter();
  try {
    // Box (50,50,100,100), 30px radius -> corner ellipse centers (80,80),
    // (120,80), (120,120), (80,120). Each 3-4-5 boundary point is 18/24 px
    // from its center: 18^2 + 24^2 = 900 = 30^2, so it is inside (<= 1).
    const d = doc([el('r', { x: 50, y: 50, width: 100, height: 100 }, { borderRadius: '30px' })]);
    assert.equal(targetIdAt(adapter, d, 62, 56), 'r', 'TL ellipse boundary point hits (<= 1)');
    assert.equal(targetIdAt(adapter, d, 62.1, 56.1), 'r', 'slightly inside TL ellipse hits');
    assert.equal(targetIdAt(adapter, d, 61.9, 55.9), null, 'slightly outside TL ellipse misses');
    assert.equal(targetIdAt(adapter, d, 138, 56), 'r', 'TR ellipse boundary point hits');
    assert.equal(targetIdAt(adapter, d, 137.9, 56.1), 'r', 'slightly inside TR ellipse hits');
    assert.equal(targetIdAt(adapter, d, 138.1, 55.9), null, 'slightly outside TR ellipse misses');
    assert.equal(targetIdAt(adapter, d, 138, 144), 'r', 'BR ellipse boundary point hits');
    assert.equal(targetIdAt(adapter, d, 137.9, 143.9), 'r', 'slightly inside BR ellipse hits');
    assert.equal(targetIdAt(adapter, d, 138.1, 144.1), null, 'slightly outside BR ellipse misses');
    assert.equal(targetIdAt(adapter, d, 62, 144), 'r', 'BL ellipse boundary point hits');
    assert.equal(targetIdAt(adapter, d, 62.1, 143.9), 'r', 'slightly inside BL ellipse hits');
    assert.equal(targetIdAt(adapter, d, 61.9, 144.1), null, 'slightly outside BL ellipse misses');
    // The corner squares [50,80)x[50,80) etc. are fully cut out.
    assert.equal(targetIdAt(adapter, d, 55, 55), null, 'TL corner square cut out');
    assert.equal(targetIdAt(adapter, d, 145, 55), null, 'TR corner square cut out');
    assert.equal(targetIdAt(adapter, d, 145, 145), null, 'BR corner square cut out');
    assert.equal(targetIdAt(adapter, d, 55, 145), null, 'BL corner square cut out');
    assert.equal(targetIdAt(adapter, d, 5, 5), null, 'far outside box misses');
    // Edge midpoints remain inside; the rectangle edges stay half-open.
    assert.equal(targetIdAt(adapter, d, 80, 50), 'r', 'top edge midpoint hits');
    assert.equal(targetIdAt(adapter, d, 50, 100), 'r', 'left edge midpoint hits');
    assert.equal(targetIdAt(adapter, d, 120, 50), 'r', 'top edge right of centre hits');
    assert.equal(targetIdAt(adapter, d, 100, 80), 'r', 'right edge midpoint hits');
    assert.equal(targetIdAt(adapter, d, 50, 80), 'r', 'left edge lower midpoint hits');
    assert.equal(targetIdAt(adapter, d, 80, 149.999), 'r', 'bottom edge interior hits');
    assert.equal(targetIdAt(adapter, d, 149.999, 80), 'r', 'right edge interior hits');
    assert.equal(targetIdAt(adapter, d, 50, 150), null, 'bottom edge half-open');
    assert.equal(targetIdAt(adapter, d, 150, 50), null, 'right edge half-open');
    assert.equal(targetIdAt(adapter, d, 100, 150), null, 'bottom edge half-open at centre');
    assert.equal(targetIdAt(adapter, d, 149.999, 149.999), null, 'BR cut corner near box corner misses');
    assert.equal(targetIdAt(adapter, d, 149.999, 50), null, 'TR cut corner near box corner misses');
    // Diagonal boundary: 30 - 30/sqrt(2) = 8.786796564403577.
    const b = 30 - 30 / Math.SQRT2;
    assert.ok(close(b, 8.786796564403577, 1e-12));
    assert.equal(targetIdAt(adapter, d, 50 + b + 0.001, 50 + b + 0.001), 'r', 'just inside TL diagonal hits');
    assert.equal(targetIdAt(adapter, d, 50 + b - 0.001, 50 + b - 0.001), null, 'just outside TL diagonal misses');
    assert.equal(targetIdAt(adapter, d, 150 - b - 0.001, 50 + b + 0.001), 'r', 'just inside TR diagonal hits');
    assert.equal(targetIdAt(adapter, d, 150 - b + 0.001, 50 + b - 0.001), null, 'just outside TR diagonal misses');
    assert.equal(targetIdAt(adapter, d, 150 - b - 0.001, 150 - b - 0.001), 'r', 'just inside BR diagonal hits');
    assert.equal(targetIdAt(adapter, d, 150 - b + 0.001, 150 - b + 0.001), null, 'just outside BR diagonal misses');
    assert.equal(targetIdAt(adapter, d, 50 + b + 0.001, 150 - b - 0.001), 'r', 'just inside BL diagonal hits');
    assert.equal(targetIdAt(adapter, d, 50 + b - 0.001, 150 - b + 0.001), null, 'just outside BL diagonal misses');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Four distinct corner radii
// ---------------------------------------------------------------------------

test('KT16-5 per-corner radii TL 30 / TR 10 / BR 20 / BL sharp 0 apply independently', () => {
  const adapter = newAdapter();
  try {
    // Box (200,0,100,100), `border-radius: 30px 10px 20px 0px`.
    const d = doc([el('q', { x: 200, y: 0, width: 100, height: 100 }, { borderRadius: '30px 10px 20px 0px' })]);
    const bTL = 30 - 30 / Math.SQRT2; // 8.786796564403577
    const bTR = 10 - 10 / Math.SQRT2; // 2.9289321881345254
    const bBR = 20 - 20 / Math.SQRT2; // 5.857864376269051

    // TL 30x30: corner square cut, diagonal boundary inside/outside.
    assert.equal(targetIdAt(adapter, d, 205, 5), null, 'TL 30px corner cut out');
    assert.equal(targetIdAt(adapter, d, 215, 15), 'q', 'TL ellipse interior hits');
    assert.equal(targetIdAt(adapter, d, 200 + bTL + 0.001, bTL + 0.001), 'q', 'just inside TL diagonal hits');
    assert.equal(targetIdAt(adapter, d, 200 + bTL - 0.001, bTL - 0.001), null, 'just outside TL diagonal misses');

    // TR 10x10: a smaller corner cuts only [290,300)x[0,10).
    assert.equal(targetIdAt(adapter, d, 299, 1), null, 'TR 10px corner cut out');
    assert.equal(targetIdAt(adapter, d, 295, 5), 'q', 'TR ellipse interior hits');
    assert.equal(targetIdAt(adapter, d, 290, 0), 'q', 'TR corner square start still hits');
    assert.equal(targetIdAt(adapter, d, 289.999, 0), 'q', 'left of TR radius unaffected');
    assert.equal(targetIdAt(adapter, d, 300 - bTR - 0.001, bTR + 0.001), 'q', 'just inside TR diagonal hits');
    assert.equal(targetIdAt(adapter, d, 300 - bTR + 0.001, bTR - 0.001), null, 'just outside TR diagonal misses');

    // BR 20x20: cuts [280,300)x[80,100).
    assert.equal(targetIdAt(adapter, d, 299, 99), null, 'BR 20px corner cut out');
    assert.equal(targetIdAt(adapter, d, 285, 85), 'q', 'BR ellipse interior hits');
    assert.equal(targetIdAt(adapter, d, 300 - bBR - 0.001, 100 - bBR - 0.001), 'q', 'just inside BR diagonal hits');
    assert.equal(targetIdAt(adapter, d, 300 - bBR + 0.001, 100 - bBR + 0.001), null, 'just outside BR diagonal misses');

    // BL radius 0: sharp corner keeps the square corner points.
    assert.equal(targetIdAt(adapter, d, 200, 99.999), 'q', 'sharp BL corner hits');
    assert.equal(targetIdAt(adapter, d, 200.001, 99.999), 'q', 'sharp BL corner interior hits');
    assert.equal(targetIdAt(adapter, d, 200, 100), null, 'bottom edge half-open');
    assert.equal(targetIdAt(adapter, d, 200, 50), 'q', 'left edge midpoint hits');
    assert.equal(targetIdAt(adapter, d, 250, 50), 'q', 'box center hits');
    assert.equal(targetIdAt(adapter, d, 250, 0), 'q', 'top edge midpoint hits');
    assert.equal(targetIdAt(adapter, d, 300, 50), null, 'right edge half-open');
    assert.equal(targetIdAt(adapter, d, 250, 100), null, 'bottom edge half-open');
    assert.equal(targetIdAt(adapter, d, 299.999, 50), 'q', 'right edge interior hits');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 6. Global overlap scaling
// ---------------------------------------------------------------------------

test('KT16-6 CSS Backgrounds 3 §5.1 overlap scaling: 100x50 with 40px 30px corners scales by f=5/7', () => {
  const adapter = newAdapter();
  try {
    // CSS global factor: min(1, 100/(40+30), 100/(30+40), 50/(40+30), 50/(30+40))
    // = 50/70 = 5/7. Every radius scales by the same factor:
    // TL/BR rx=ry=40*5/7=28.5714, TR/BL rx=ry=30*5/7=21.4286.
    const d = doc([el('o', { x: 0, y: 0, width: 100, height: 50 }, { borderRadius: '40px 30px' })]);
    const f = 50 / 70;
    assert.ok(close(f, 0.7142857142857143, 1e-12));
    const rTL = 40 * f;
    const rTR = 30 * f;
    assert.ok(close(rTL, 28.571428571428573, 1e-9));
    assert.ok(close(rTR, 21.428571428571427, 1e-9));
    const bTL = rTL - rTL / Math.SQRT2; // 8.36837768038436
    const bTRx = 100 - rTR + rTR / Math.SQRT2; // 93.72371673971173
    const bTRy = rTR - rTR / Math.SQRT2; // 6.2762832602882686
    const bBR = rTL - rTL / Math.SQRT2;
    const bBLx = rTR - rTR / Math.SQRT2;
    const bBLy = 50 - rTR + rTR / Math.SQRT2;

    assert.equal(targetIdAt(adapter, d, bTL + 0.001, bTL + 0.001), 'o', 'just inside scaled TL ellipse hits');
    assert.equal(targetIdAt(adapter, d, bTL - 0.001, bTL - 0.001), null, 'just outside scaled TL ellipse misses');
    assert.equal(targetIdAt(adapter, d, bTRx - 0.001, bTRy + 0.001), 'o', 'just inside scaled TR ellipse hits');
    assert.equal(targetIdAt(adapter, d, bTRx + 0.001, bTRy - 0.001), null, 'just outside scaled TR ellipse misses');
    assert.equal(targetIdAt(adapter, d, 100 - bBR - 0.001, 50 - bBR - 0.001), 'o', 'just inside scaled BR ellipse hits');
    assert.equal(targetIdAt(adapter, d, 100 - bBR + 0.001, 50 - bBR + 0.001), null, 'just outside scaled BR ellipse misses');
    assert.equal(targetIdAt(adapter, d, bBLx + 0.001, bBLy - 0.001), 'o', 'just inside scaled BL ellipse hits');
    assert.equal(targetIdAt(adapter, d, bBLx - 0.001, bBLy + 0.001), null, 'just outside scaled BL ellipse misses');
    // Each corner ellipse center is inside its own scaled shape.
    assert.equal(targetIdAt(adapter, d, rTL, rTL), 'o', 'scaled TL ellipse center hits');
    assert.equal(targetIdAt(adapter, d, 100 - rTR, rTR), 'o', 'scaled TR ellipse center hits');
    assert.equal(targetIdAt(adapter, d, 100 - rTL, 50 - rTL), 'o', 'scaled BR ellipse center hits');
    assert.equal(targetIdAt(adapter, d, rTR, 50 - rTR), 'o', 'scaled BL ellipse center hits');
    // The pre-scaling per-corner shape is NOT applied: a per-corner clamp
    // would leave TL radius 40 and TR radius 30, cutting (8,8) (which the
    // scaled TL ellipse contains) and keeping (97,4) (which the scaled TR
    // ellipse excludes).
    assert.equal(targetIdAt(adapter, d, 8, 8), null, 'point outside scaled TL ellipse misses');
    assert.equal(targetIdAt(adapter, d, 9, 9), 'o', 'point inside scaled TL ellipse hits');
    assert.equal(targetIdAt(adapter, d, 94, 9), 'o', 'point inside scaled TR ellipse hits');
    assert.equal(targetIdAt(adapter, d, 97, 4), null, 'point outside scaled TR ellipse misses');
    assert.equal(targetIdAt(adapter, d, 5, 5), null, 'TL corner cut');
    assert.equal(targetIdAt(adapter, d, 98, 2), null, 'TR corner cut');
    assert.equal(targetIdAt(adapter, d, 98, 48), null, 'BR corner cut');
    assert.equal(targetIdAt(adapter, d, 2, 48), null, 'BL corner cut');
    assert.equal(targetIdAt(adapter, d, 12, 12), 'o', 'TL interior hits');
    assert.equal(targetIdAt(adapter, d, 91, 41), 'o', 'BR interior hits');
    assert.equal(targetIdAt(adapter, d, 14, 38), 'o', 'BL interior hits');
    assert.equal(targetIdAt(adapter, d, 50, 25), 'o', 'center hits');
    assert.equal(targetIdAt(adapter, d, 50, 49.99), 'o', 'bottom interior hits');
    assert.equal(targetIdAt(adapter, d, 50, 0), 'o', 'top edge midpoint hits');
    assert.equal(targetIdAt(adapter, d, 50, 50), null, 'bottom edge half-open');
    assert.equal(targetIdAt(adapter, d, 0, 25), null, 'left edge half-open');
    assert.equal(targetIdAt(adapter, d, 0, 0), null, 'corner origin cut out');
    assert.equal(targetIdAt(adapter, d, 100, 25), null, 'right edge half-open');

    // No overlap -> factor 1: a 10px radius keeps its exact 10px shape.
    const dn = doc([el('s', { x: 0, y: 0, width: 100, height: 50 }, { borderRadius: '10px' })]);
    assert.equal(targetIdAt(adapter, dn, 2, 2), null, '10px radius cuts (2,2)');
    assert.equal(targetIdAt(adapter, dn, 5, 5), 's', '10px radius keeps (5,5)');
    assert.equal(targetIdAt(adapter, dn, 8, 8), 's');
    assert.equal(targetIdAt(adapter, dn, 95, 5), 's', '10px TR keeps (95,5)');
    assert.equal(targetIdAt(adapter, dn, 95, 45), 's', '10px BR keeps (95,45)');
    assert.equal(targetIdAt(adapter, dn, 98, 2), null, '10px TR cuts (98,2)');
    assert.equal(targetIdAt(adapter, dn, 98, 48), null, '10px BR cuts (98,48)');
    assert.equal(targetIdAt(adapter, dn, 2, 48), null, '10px BL cuts (2,48)');
    assert.equal(targetIdAt(adapter, dn, 0, 25), 's', 'left edge midpoint hits');
    assert.equal(targetIdAt(adapter, dn, 100, 25), null, 'right edge half-open');
    assert.equal(targetIdAt(adapter, dn, 50, 50), null, 'bottom edge half-open');
    assert.equal(targetIdAt(adapter, dn, 50, 25), 's');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 7. clipRect exclusion + overflow clipping
// ---------------------------------------------------------------------------

test('KT16-7 clipRect exclusion: own clip, transformed AABB, nested intersection, disjoint clip, overflow escape', () => {
  const adapter = newAdapter();
  try {
    // Node clipRect [0,40)x[300,380) on a box (0,300,80,80).
    const d = doc([
      el('c', { x: 0, y: 300, width: 80, height: 80, clipRect: { x: 0, y: 300, width: 40, height: 80 } }),
      el('t', { x: 0, y: 300, width: 80, height: 80, clipRect: { x: 0, y: 300, width: 40, height: 80 } }, { transform: 'translate(100px, 0px)' }),
    ]);
    assert.equal(targetIdAt(adapter, d, 0, 300), 'c', 'clip origin inclusive');
    assert.equal(targetIdAt(adapter, d, 39, 320), 'c', 'inside clip hits');
    assert.equal(targetIdAt(adapter, d, 39.999, 379.999), 'c', 'clip far corner interior hits');
    assert.equal(targetIdAt(adapter, d, 40, 320), null, 'clip right edge half-open');
    assert.equal(targetIdAt(adapter, d, 0, 380), null, 'clip bottom edge half-open');
    assert.equal(targetIdAt(adapter, d, 0, 299.999), null, 'above clip misses');
    assert.equal(targetIdAt(adapter, d, -0.001, 300), null, 'left of clip misses');
    // Transformed node: clipRect [0,40)x[300,380) becomes AABB [100,140)x[300,380).
    assert.equal(targetIdAt(adapter, d, 120, 320), 't', 'transformed clip AABB interior hits');
    assert.equal(targetIdAt(adapter, d, 139.999, 320), 't', 'inside transformed clip near right edge');
    assert.equal(targetIdAt(adapter, d, 140, 320), null, 'transformed clip right edge half-open');
    assert.equal(targetIdAt(adapter, d, 99.999, 320), null, 'left of transformed clip AABB misses');
    assert.equal(targetIdAt(adapter, d, 150, 320), null, 'beyond transformed clip misses');
    assert.equal(targetIdAt(adapter, d, 120, 300), 't', 'transformed clip top edge inclusive');
    assert.equal(targetIdAt(adapter, d, 120, 380), null, 'transformed clip bottom edge half-open');

    // Nested clips intersect: parent [0,50)x[0,50) and child [30,80)x[0,50)
    // intersect to [30,50)x[0,50); outside the intersection prunes the child
    // but the parent itself still hits where its own clip contains the point.
    const dp = doc([
      el('p', { x: 0, y: 0, width: 100, height: 100, clipRect: { x: 0, y: 0, width: 50, height: 50 } }, null, [
        el('k', { x: 0, y: 0, width: 100, height: 100, clipRect: { x: 30, y: 0, width: 50, height: 50 } }),
      ]),
    ]);
    assert.equal(targetIdAt(adapter, dp, 0, 0), 'p', 'child pruned, parent clip origin hits');
    assert.equal(targetIdAt(adapter, dp, 25, 25), 'p', 'child pruned outside intersection, parent hits');
    assert.equal(targetIdAt(adapter, dp, 29.999, 25), 'p', 'just left of child clip, parent hits');
    assert.equal(targetIdAt(adapter, dp, 30, 25), 'k', 'child clip left edge inclusive');
    assert.equal(targetIdAt(adapter, dp, 49.999, 25), 'k', 'inside intersection hits child');
    assert.equal(targetIdAt(adapter, dp, 50, 25), null, 'intersection right edge half-open');
    assert.equal(targetIdAt(adapter, dp, 80, 25), null, 'child-only clip region outside parent clip pruned');

    // Disjoint clip: the node is unhittable everywhere.
    const dd = doc([el('e', { x: 0, y: 0, width: 100, height: 100, clipRect: { x: 200, y: 200, width: 10, height: 10 } }, { borderRadius: '30px' })]);
    assert.equal(targetIdAt(adapter, dd, 50, 50), null, 'disjoint clip excludes box interior');
    assert.equal(targetIdAt(adapter, dd, 5, 5), null, 'disjoint clip excludes corner');
    assert.equal(targetIdAt(adapter, dd, 205, 205), null, 'point inside clip but outside box misses');

    // Overflow clipping: static parent clips children (AABB), absolute child
    // escapes a static overflow-hidden parent, stays clipped under a
    // positioned parent, fixed child escapes without a transformed ancestor
    // and is clipped with one; per-axis overflow clips only its own axis.
    const stat = doc([el('stat', { x: 0, y: 0, width: 100, height: 100 }, { overflow: 'hidden' }, [
      el('sc', { x: 50, y: 50, width: 100, height: 100 }),
    ])]);
    assert.equal(targetIdAt(adapter, stat, 120, 80), null, 'static overflow-hidden parent clips child');
    assert.equal(targetIdAt(adapter, stat, 100, 80), null, 'overflow clip right edge half-open');
    assert.equal(targetIdAt(adapter, stat, 99.999, 80), 'sc', 'inside overflow clip hits child');
    assert.equal(targetIdAt(adapter, stat, 80, 80), 'sc');
    assert.equal(targetIdAt(adapter, stat, 20, 20), 'stat', 'parent own box hits outside child');
    assert.equal(targetIdAt(adapter, stat, 50, 50), 'sc', 'child covers parent at overlap');

    const absDoc = doc([el('stat', { x: 0, y: 0, width: 100, height: 100 }, { overflow: 'hidden' }, [
      el('abs', { x: 50, y: 50, width: 100, height: 100 }, { position: 'absolute' }),
    ])]);
    assert.equal(targetIdAt(adapter, absDoc, 120, 80), 'abs', 'absolute child escapes static overflow clip');
    assert.equal(targetIdAt(adapter, absDoc, 80, 80), 'abs');
    assert.equal(targetIdAt(adapter, absDoc, 20, 20), 'stat');

    const posDoc = doc([el('pos', { x: 0, y: 200, width: 100, height: 100 }, { overflow: 'hidden', position: 'relative' }, [
      el('abspos', { x: 50, y: 250, width: 100, height: 100 }, { position: 'absolute' }),
    ])]);
    assert.equal(targetIdAt(adapter, posDoc, 120, 280), null, 'absolute child clipped by positioned containing block');
    assert.equal(targetIdAt(adapter, posDoc, 80, 280), 'abspos', 'inside containing-block clip hits');
    assert.equal(targetIdAt(adapter, posDoc, 100, 280), null, 'containing-block clip right edge half-open');
    assert.equal(targetIdAt(adapter, posDoc, 20, 220), 'pos', 'positioned parent own box hits');

    const fixedDoc = doc([el('fx', { x: 0, y: 400, width: 100, height: 100 }, { overflow: 'hidden' }, [
      el('fc', { x: 150, y: 450, width: 50, height: 50 }, { position: 'fixed' }),
    ])]);
    assert.equal(targetIdAt(adapter, fixedDoc, 160, 460), 'fc', 'fixed child escapes untransformed overflow clip');
    assert.equal(targetIdAt(adapter, fixedDoc, 120, 460), null, 'outside fixed child box misses');
    assert.equal(targetIdAt(adapter, fixedDoc, 199.999, 499.999), 'fc', 'fixed child interior near edge');
    assert.equal(targetIdAt(adapter, fixedDoc, 200, 460), null, 'fixed child right edge half-open');

    const fixedTfDoc = doc([el('tf', { x: 0, y: 600, width: 100, height: 100 }, { overflow: 'hidden', transform: 'translate(10px, 0px)' }, [
      el('tfc', { x: 150, y: 650, width: 50, height: 50 }, { position: 'fixed' }),
    ])]);
    assert.equal(targetIdAt(adapter, fixedTfDoc, 160, 660), null, 'fixed child clipped under transformed ancestor');
    assert.equal(targetIdAt(adapter, fixedTfDoc, 105, 660), 'tf', 'transformed parent box hits at shifted interior');

    const axisDoc = doc([el('ax', { x: 0, y: 800, width: 100, height: 100 }, { overflowX: 'hidden', overflowY: 'visible' }, [
      el('axc', { x: 50, y: 850, width: 100, height: 300 }),
    ])]);
    assert.equal(targetIdAt(adapter, axisDoc, 120, 900), null, 'overflow-x hidden clips horizontally');
    assert.equal(targetIdAt(adapter, axisDoc, 100, 900), null, 'overflow-x clip right edge half-open');
    assert.equal(targetIdAt(adapter, axisDoc, 99.999, 900), 'axc', 'inside x clip hits');
    assert.equal(targetIdAt(adapter, axisDoc, 80, 1000), 'axc', 'overflow-y visible leaves y unclipped');
    assert.equal(targetIdAt(adapter, axisDoc, 80, 1149.999), 'axc', 'unclipped y extends to box bottom');
    assert.equal(targetIdAt(adapter, axisDoc, 80, 1150), null, 'child own bottom edge half-open');

    const visDoc = doc([el('v', { x: 0, y: 0, width: 100, height: 100 }, { overflow: 'visible' }, [
      el('vc', { x: 50, y: 50, width: 100, height: 100 }),
    ])]);
    assert.equal(targetIdAt(adapter, visDoc, 120, 80), 'vc', 'overflow visible does not clip child');
    assert.equal(targetIdAt(adapter, visDoc, 80, 80), 'vc');
    assert.equal(targetIdAt(adapter, visDoc, 20, 20), 'v');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 8. Rounded corners combined with clipRect and transforms
// ---------------------------------------------------------------------------

test('KT16-8 rounded corners combine with clipRect and transforms in local space', () => {
  const adapter = newAdapter();
  try {
    // Box (0,0,100,100), clip [0,100)x[0,50), radius 30: the clip keeps the
    // top half and the radius still cuts the top corners; the bottom radius
    // corners are outside the clip anyway.
    const rc = doc([el('rc', { x: 0, y: 0, width: 100, height: 100, clipRect: { x: 0, y: 0, width: 100, height: 50 } }, { borderRadius: '30px' })]);
    assert.equal(targetIdAt(adapter, rc, 50, 25), 'rc', 'top interior inside clip hits');
    assert.equal(targetIdAt(adapter, rc, 50, 49.999), 'rc', 'inside clip near bottom edge');
    assert.equal(targetIdAt(adapter, rc, 50, 50), null, 'clip bottom edge half-open');
    assert.equal(targetIdAt(adapter, rc, 50, 75), null, 'below clip excluded even though box covers');
    assert.equal(targetIdAt(adapter, rc, 5, 5), null, 'TL rounded corner cut inside clip');
    assert.equal(targetIdAt(adapter, rc, 12, 6), 'rc', 'TL ellipse boundary inside clip hits');
    assert.equal(targetIdAt(adapter, rc, 88, 6), 'rc', 'TR ellipse boundary inside clip hits');
    assert.equal(targetIdAt(adapter, rc, 95, 45), 'rc', 'bottom of clipped region at TR is interior');
    assert.equal(targetIdAt(adapter, rc, 5, 45), 'rc', 'bottom of clipped region at TL is interior');

    // Radius 30 + translate(50px, 0): ellipse cuts in local coordinates, so
    // visual (55,5) is local (5,5) (cut) and visual (65,15) is local (15,15).
    const tr = doc([el('tr', { x: 0, y: 0, width: 100, height: 100 }, { borderRadius: '30px', transform: 'translate(50px, 0px)' })]);
    assert.equal(targetIdAt(adapter, tr, 55, 5), null, 'translated rounded TL corner cut');
    assert.equal(targetIdAt(adapter, tr, 65, 15), 'tr', 'translated rounded interior hits');
    assert.equal(targetIdAt(adapter, tr, 100, 50), 'tr', 'translated center hits');
    assert.equal(targetIdAt(adapter, tr, 50, 50), 'tr', 'translated left edge inclusive');
    assert.equal(targetIdAt(adapter, tr, 49.99, 50), null, 'left of translated box misses');
    assert.equal(targetIdAt(adapter, tr, 150, 50), null, 'translated right edge half-open');
    assert.equal(targetIdAt(adapter, tr, 149.99, 50), 'tr', 'inside translated right edge hits');
    assert.equal(targetIdAt(adapter, tr, 50, 0), null, 'translated top-left corner square cut');

    // Radius 30 + rotate(90deg) about center (250,50): visual TL corner maps
    // to local BL, which is also cut; visual TL (205,5) maps to local (5,95).
    const tilt = doc([el('tilt', { x: 200, y: 0, width: 100, height: 100 }, { borderRadius: '30px', transform: 'rotate(90deg)' })]);
    assert.equal(targetIdAt(adapter, tilt, 295, 5), null, 'rotated cut-out TL corner excludes');
    assert.equal(targetIdAt(adapter, tilt, 205, 5), null, 'rotated visual TL maps to local BL (cut)');
    assert.equal(targetIdAt(adapter, tilt, 250, 50), 'tilt', 'rotated center hits');
    assert.equal(targetIdAt(adapter, tilt, 218, 18), 'tilt', 'rotated local interior hits');
    assert.equal(targetIdAt(adapter, tilt, 285, 15), 'tilt', 'rotated local ellipse interior hits');
    assert.equal(targetIdAt(adapter, tilt, 301, 50), null, 'outside rotated box misses');
    assert.equal(targetIdAt(adapter, tilt, 200, 50), null, 'rotated left edge half-open');
    assert.equal(targetIdAt(adapter, tilt, 300, 50), 'tilt', 'rotated right edge interior');
    assert.equal(targetIdAt(adapter, tilt, 250, 0), 'tilt', 'rotated top edge interior');
    assert.equal(targetIdAt(adapter, tilt, 250, 100), null, 'rotated bottom edge half-open');

    // Radius + clip + translate on one node: clip AABB shifts to [10,110)x[0,50),
    // the radius stays local so the visual TL corner is at local (0,0) -> (10,0).
    const combo = doc([el('rc', { x: 0, y: 0, width: 100, height: 100, clipRect: { x: 0, y: 0, width: 100, height: 50 } }, { borderRadius: '30px', transform: 'translate(10px, 0px)' })]);
    assert.equal(targetIdAt(adapter, combo, 60, 25), 'rc', 'combined interior hits');
    assert.equal(targetIdAt(adapter, combo, 60, 49.999), 'rc', 'combined clip interior hits');
    assert.equal(targetIdAt(adapter, combo, 60, 50), null, 'combined clip bottom edge half-open');
    assert.equal(targetIdAt(adapter, combo, 15, 5), null, 'combined local TL corner cut');
    assert.equal(targetIdAt(adapter, combo, 25, 15), 'rc', 'combined local interior hits');
    assert.equal(targetIdAt(adapter, combo, 110, 50), null, 'combined clip right edge half-open');
    assert.equal(targetIdAt(adapter, combo, 109.99, 50), null, 'combined clip bottom edge still half-open');
    assert.equal(targetIdAt(adapter, combo, 50, 25), 'rc');
    assert.equal(targetIdAt(adapter, combo, 10, 50), null, 'combined clip bottom-left corner excluded');
    assert.equal(targetIdAt(adapter, combo, 9.999, 50), null, 'combined left of clip misses');
    assert.equal(targetIdAt(adapter, combo, 105, 45), 'rc', 'combined bottom-right inside clip hits');

    // Rounded parent does not clip sharp children (radius is the parent's own
    // shape only); overflow hidden clips by AABB, not by the rounded shape.
    const nested = doc([el('p', { x: 0, y: 0, width: 100, height: 100 }, { borderRadius: '30px' }, [
      el('c', { x: 0, y: 0, width: 20, height: 20 }),
    ])]);
    assert.equal(targetIdAt(adapter, nested, 5, 5), 'c', 'sharp child hits inside parent cut corner');
    assert.equal(targetIdAt(adapter, nested, 25, 25), 'p', 'parent interior hits');
    assert.equal(targetIdAt(adapter, nested, 40, 40), 'p', 'parent interior hits away from child');

    const ovRounded = doc([el('p', { x: 0, y: 0, width: 100, height: 100 }, { overflow: 'hidden', borderRadius: '30px' }, [
      el('c', { x: 0, y: 0, width: 100, height: 100 }),
    ])]);
    assert.equal(targetIdAt(adapter, ovRounded, 50, 50), 'c', 'overflow-hidden child interior hits');
    assert.equal(targetIdAt(adapter, ovRounded, 5, 5), 'c', 'overflow AABB clip is rectangular, not rounded');
    assert.equal(targetIdAt(adapter, ovRounded, 12, 6), 'c', 'overflow clip does not follow parent radius');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 9. StyleRecord v2 radius words through packer + kernel
// ---------------------------------------------------------------------------

test('KT16-9 StyleRecord v2 rev0/rev1 radius words 101..104 drive rounded-rect and overlap scaling', () => {
  const adapter = newAdapter();
  try {
    const row = new Uint32Array(128);
    row[0] = 0;
    row[1] = 2;
    row[101] = f32Bits(30);
    row[102] = f32Bits(10);
    row[103] = f32Bits(20);
    row[104] = f32Bits(0);
    const v = { nodeType: 1, tagName: 'DIV', id: 'v', childNodes: [], _rect: { x: 200, y: 0, width: 100, height: 100 }, styleRecordV2: row };
    const d = doc([v]);

    // Packed row round-trips the four radius f32 words verbatim.
    const packed = packHit1(d, { getLayoutOf: layoutOf });
    const styleOffset = packed.words[9];
    assert.equal(packed.words[8], 1, 'one style row');
    assert.equal(packed.words[styleOffset + 101], f32Bits(30));
    assert.equal(packed.words[styleOffset + 102], f32Bits(10));
    assert.equal(packed.words[styleOffset + 103], f32Bits(20));
    assert.equal(packed.words[styleOffset + 104], f32Bits(0));
    assert.equal(f32Value(packed.words[styleOffset + 101]), 30);
    assert.equal(f32Value(packed.words[styleOffset + 102]), 10);
    assert.equal(f32Value(packed.words[styleOffset + 103]), 20);
    assert.equal(f32Value(packed.words[styleOffset + 104]), 0);

    // Same four-corner geometry as the plain-object case.
    assert.equal(targetIdAt(adapter, d, 205, 5), null, 'v2 TL 30px corner cut');
    assert.equal(targetIdAt(adapter, d, 215, 15), 'v', 'v2 TL interior hits');
    assert.equal(targetIdAt(adapter, d, 295, 5), 'v', 'v2 TR 10px interior hits');
    assert.equal(targetIdAt(adapter, d, 299, 1), null, 'v2 TR 10px corner cut');
    assert.equal(targetIdAt(adapter, d, 290, 0), 'v', 'v2 TR radius start hits');
    assert.equal(targetIdAt(adapter, d, 285, 85), 'v', 'v2 BR 20px interior hits');
    assert.equal(targetIdAt(adapter, d, 299, 99), null, 'v2 BR 20px corner cut');
    assert.equal(targetIdAt(adapter, d, 200, 99.5), 'v', 'v2 BL radius 0 sharp corner hits');
    assert.equal(targetIdAt(adapter, d, 200, 100), null, 'v2 bottom edge half-open');
    assert.equal(targetIdAt(adapter, d, 250, 50), 'v', 'v2 center hits');

    // rev1 schema row with the same radius word.
    const rev1 = new Uint32Array(128);
    rev1[0] = 1;
    rev1[1] = 2;
    rev1[101] = f32Bits(30);
    v.styleRecordV2 = rev1;
    assert.equal(targetIdAt(adapter, d, 205, 5), null, 'v2 rev1 TL 30px corner cut');
    assert.equal(targetIdAt(adapter, d, 215, 15), 'v', 'v2 rev1 TL interior hits');
    assert.equal(targetIdAt(adapter, d, 250, 50), 'v', 'v2 rev1 center hits');

    // v2 overlap scaling: 100x50 box with TL=40 TR=30 BR=40 BL=30 scales by
    // f = 5/7; the scaled shape excludes (8,8) and includes (9,9)/(94,9).
    const overlapRow = new Uint32Array(128);
    overlapRow[0] = 0;
    overlapRow[1] = 2;
    overlapRow[101] = f32Bits(40);
    overlapRow[102] = f32Bits(30);
    overlapRow[103] = f32Bits(40);
    overlapRow[104] = f32Bits(30);
    v.styleRecordV2 = overlapRow;
    v._rect = { x: 0, y: 0, width: 100, height: 50 };
    assert.equal(targetIdAt(adapter, d, 8, 8), null, 'v2 scaled TL excludes (8,8)');
    assert.equal(targetIdAt(adapter, d, 9, 9), 'v', 'v2 scaled TL includes (9,9)');
    assert.equal(targetIdAt(adapter, d, 94, 9), 'v', 'v2 scaled TR includes (94,9)');
    assert.equal(targetIdAt(adapter, d, 97, 4), null, 'v2 scaled TR excludes (97,4)');
    assert.equal(targetIdAt(adapter, d, 50, 25), 'v', 'v2 scaled center hits');
    assert.equal(targetIdAt(adapter, d, 0, 25), null, 'v2 scaled left edge half-open');
    assert.equal(targetIdAt(adapter, d, 50, 50), null, 'v2 scaled bottom edge half-open');

    // Packed fingerprint is deterministic across repeated packs.
    const a = packHit1(d, { getLayoutOf: layoutOf });
    const b = packHit1(d, { getLayoutOf: layoutOf });
    assert.equal(a.fingerprint, b.fingerprint, 'pack fingerprint deterministic');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 10. Direct wasm export calls with ptr/len memory staging
// ---------------------------------------------------------------------------

test('KT16-10 direct air_hit_* exports: ptr/len staging, result rows, collectAll, memory growth view refresh', () => {
  const ex = CORE.exports;
  const p = el('p', { x: 0, y: 0, width: 100, height: 100 }, { borderRadius: '30px' }, [
    el('c', { x: 0, y: 0, width: 100, height: 100 }, { borderRadius: '30px' }),
  ]);
  const d = doc([p]);
  const packed = packHit1(d, { getLayoutOf: layoutOf });
  assert.equal(packed.nodeCount, 2);
  assert.equal(packed.nodes[0].id, 'p');
  assert.equal(packed.nodes[1].id, 'c');
  assert.equal(packed.words[0], 0x31544948, 'HIT1 magic');
  assert.equal(packed.words[1], 1, 'HIT1 version');
  assert.equal(packed.words[3], packed.words.length, 'header totalWords matches array length');

  // Memory growth: a stale view detaches after a growing staging request, so
  // views must be recreated from memory.buffer after every call.
  const staleView = new Uint8Array(ex.memory.buffer, 0, 16);
  const growPtr = ex.air_hit_input_ensure(16 * 1024 * 1024);
  assert.notEqual(growPtr, 0, 'large staging request succeeds');
  assert.equal(growPtr % 4, 0);
  assert.equal(staleView.byteLength, 0, 'old view detached after memory growth');
  new Uint8Array(ex.memory.buffer, growPtr, 2).set([0x5a, 0xa5]);
  assert.deepEqual(Array.from(new Uint8Array(ex.memory.buffer, growPtr, 2)), [0x5a, 0xa5]);

  const handle = ex.air_hit_session_new();
  assert.notEqual(handle, 0);
  try {
    const ptr = stageWords(ex, packed.words);
    assert.equal(ex.air_hit_set_scene(handle, ptr, packed.words.length), HIT_CORE_STATUS.OK);
    assert.equal(ex.air_hit_last_status(handle), HIT_CORE_STATUS.OK);

    // Single mode at center: topmost child row 1, path rows [0,1].
    assert.equal(ex.air_hit_test(handle, 50, 50, 0), HIT_CORE_STATUS.OK);
    assert.equal(ex.air_hit_last_status(handle), HIT_CORE_STATUS.OK);
    let hits = readResultRows(ex, handle, 'air_hit_hit_count', 'air_hit_hits_ptr');
    let path = readResultRows(ex, handle, 'air_hit_path_count', 'air_hit_path_ptr');
    assert.equal(hits.count, 1, 'single mode returns one hit');
    assert.deepEqual(hits.rows, [1], 'topmost hit is child row 1');
    assert.equal(path.count, 2, 'path holds parent then child');
    assert.deepEqual(path.rows, [0, 1], 'path rows outermost..target');

    // collectAll (flags bit 0): topmost-first full list [1,0].
    assert.equal(ex.air_hit_test(handle, 50, 50, 1), HIT_CORE_STATUS.OK);
    hits = readResultRows(ex, handle, 'air_hit_hit_count', 'air_hit_hits_ptr');
    path = readResultRows(ex, handle, 'air_hit_path_count', 'air_hit_path_ptr');
    assert.equal(hits.count, 2, 'collectAll returns both nodes');
    assert.deepEqual(hits.rows, [1, 0], 'collectAll order topmost-first');
    assert.deepEqual(path.rows, [0, 1], 'path for topmost hit');

    // Corner (5,5) is cut by radius 30 on both nodes: no hits, null pointers.
    assert.equal(ex.air_hit_test(handle, 5, 5, 0), HIT_CORE_STATUS.OK);
    hits = readResultRows(ex, handle, 'air_hit_hit_count', 'air_hit_hits_ptr');
    path = readResultRows(ex, handle, 'air_hit_path_count', 'air_hit_path_ptr');
    assert.equal(hits.count, 0);
    assert.equal(hits.ptr, 0, 'null hits pointer when count is 0');
    assert.equal(path.count, 0);
    assert.equal(path.ptr, 0, 'null path pointer when count is 0');

    // Ellipse boundary (12,6) hits both nodes in collectAll mode.
    assert.equal(ex.air_hit_test(handle, 12, 6, 1), HIT_CORE_STATUS.OK);
    hits = readResultRows(ex, handle, 'air_hit_hit_count', 'air_hit_hits_ptr');
    assert.deepEqual(hits.rows, [1, 0], 'ellipse boundary hits both rounded nodes');

    // Invalid flags (bit 1) and non-finite points are typed statuses.
    assert.equal(ex.air_hit_test(handle, 50, 50, 2), HIT_CORE_STATUS.INVALID_ARGUMENT);
    assert.equal(ex.air_hit_last_status(handle), HIT_CORE_STATUS.INVALID_ARGUMENT);
    assert.equal(ex.air_hit_test(handle, 50, 50, 0xffffffff), HIT_CORE_STATUS.INVALID_ARGUMENT);
    assert.equal(ex.air_hit_test(handle, NaN, 0, 0), HIT_CORE_STATUS.NON_FINITE_POINT);
    assert.equal(ex.air_hit_last_status(handle), HIT_CORE_STATUS.NON_FINITE_POINT);
    assert.equal(ex.air_hit_test(handle, Infinity, 0, 0), HIT_CORE_STATUS.NON_FINITE_POINT);
    assert.equal(ex.air_hit_test(handle, 0, -Infinity, 0), HIT_CORE_STATUS.NON_FINITE_POINT);
    // A rejected call clears previous result buffers.
    hits = readResultRows(ex, handle, 'air_hit_hit_count', 'air_hit_hits_ptr');
    assert.equal(hits.count, 0, 'rejected test clears result buffers');
  } finally {
    assert.equal(ex.air_hit_session_free(handle), HIT_CORE_STATUS.OK);
    assert.equal(ex.air_hit_session_free(handle), HIT_CORE_STATUS.INVALID_HANDLE, 'double free rejected');
  }

  // Fresh session: no scene -> NO_SCENE.
  const h2 = ex.air_hit_session_new();
  try {
    assert.equal(ex.air_hit_test(h2, 0, 0, 0), HIT_CORE_STATUS.NO_SCENE);
    assert.equal(ex.air_hit_last_status(h2), HIT_CORE_STATUS.NO_SCENE);
  } finally {
    ex.air_hit_session_free(h2);
  }

  // Invalid handle statuses.
  assert.equal(ex.air_hit_session_free(0), HIT_CORE_STATUS.INVALID_HANDLE);
  assert.equal(ex.air_hit_last_status(0), HIT_CORE_STATUS.INVALID_HANDLE);
  assert.equal(ex.air_hit_test(0, 0, 0, 0), HIT_CORE_STATUS.INVALID_HANDLE);
  assert.equal(ex.air_hit_set_scene(0, 0, 0), HIT_CORE_STATUS.INVALID_HANDLE);
  assert.equal(ex.air_hit_hit_count(0), 0);
  assert.equal(ex.air_hit_hits_ptr(0), 0);
  assert.equal(ex.air_hit_path_count(0), 0);
  assert.equal(ex.air_hit_path_ptr(0), 0);
});

// ---------------------------------------------------------------------------
// 11. Fail-closed typed statuses and adapter fault injection
// ---------------------------------------------------------------------------

test('KT16-11 malformed HIT1 scenes fail closed with typed statuses and stay atomic', () => {
  const ex = CORE.exports;
  const row = new Uint32Array(128);
  row[0] = 0;
  row[1] = 2;
  row[101] = f32Bits(30);
  const r = { nodeType: 1, tagName: 'DIV', id: 'r', childNodes: [], _rect: { x: 0, y: 0, width: 100, height: 100, clipRect: { x: 0, y: 0, width: 100, height: 50 } }, styleRecordV2: row };
  const d = doc([r]);
  const packed = packHit1(d, { getLayoutOf: layoutOf });
  const nodeOff = packed.words[5];
  const styleOff = packed.words[9];
  const boxOff = packed.words[11];

  const handle = ex.air_hit_session_new();
  try {
    const tryWords = (words) => {
      const ptr = stageWords(ex, words);
      return ex.air_hit_set_scene(handle, ptr, words.length);
    };
    const mutated = (mutate) => {
      const copy = new Uint32Array(packed.words);
      mutate(copy);
      return tryWords(copy);
    };

    assert.equal(tryWords(packed.words), HIT_CORE_STATUS.OK, 'control scene decodes');
    assert.equal(mutated((w) => { w[0] = 0; }), HIT_CORE_STATUS.HIT1_BAD_MAGIC, 'bad magic -> 10');
    assert.equal(mutated((w) => { w[1] = 2; }), HIT_CORE_STATUS.HIT1_BAD_VERSION, 'bad version -> 11');
    assert.equal(mutated((w) => { w[2] = 2; }), HIT_CORE_STATUS.HIT1_BAD_FLAGS, 'unknown header flag -> 12');
    assert.equal(mutated((w) => { w[3] += 1; }), HIT_CORE_STATUS.HIT1_BAD_LAYOUT, 'totalWords mismatch -> 13');
    assert.equal(mutated((w) => { w[14] = 1; }), HIT_CORE_STATUS.HIT1_BAD_LAYOUT, 'reserved header word 14 -> 13');
    assert.equal(mutated((w) => { w[15] = 1; }), HIT_CORE_STATUS.HIT1_BAD_LAYOUT, 'reserved header word 15 -> 13');
    assert.equal(mutated((w) => { w[nodeOff + 7] = 9; }), HIT_CORE_STATUS.HIT1_BAD_ROW, 'unknown node kind -> 15');
    assert.equal(mutated((w) => { w[nodeOff + 8] = 1 << 9; }), HIT_CORE_STATUS.HIT1_BAD_ROW, 'unknown node flag -> 15');
    assert.equal(mutated((w) => { w[nodeOff] = 99; }), HIT_CORE_STATUS.HIT1_OUT_OF_RANGE, 'parent out of range -> 14');
    assert.equal(mutated((w) => { w[boxOff + 4] = 0x7f800000; }), HIT_CORE_STATUS.HIT1_NON_FINITE_GEOMETRY, 'infinite box x -> 16');
    assert.equal(mutated((w) => { w[boxOff + 6] = f32Bits(-1); }), HIT_CORE_STATUS.HIT1_BAD_ROW, 'negative box width -> 15');
    assert.equal(mutated((w) => { w[styleOff] = 4; }), HIT_CORE_STATUS.HIT1_BAD_ROW, 'unknown style schema rev -> 15');
    assert.equal(mutated((w) => { w[styleOff + 101] = 0x7fc00000; }), HIT_CORE_STATUS.HIT1_NON_FINITE_GEOMETRY, 'NaN radius -> 16');

    // Staging argument validation: null/misaligned pointers and absurd counts.
    assert.equal(ex.air_hit_set_scene(handle, 0, packed.words.length), HIT_CORE_STATUS.INVALID_ARGUMENT);
    assert.equal(ex.air_hit_set_scene(handle, 3, packed.words.length), HIT_CORE_STATUS.INVALID_ARGUMENT);
    assert.equal(ex.air_hit_set_scene(handle, stageWords(ex, packed.words), 0xffffffff), HIT_CORE_STATUS.INVALID_ARGUMENT);

    // Atomicity: a valid scene set before the failures is still testable and
    // the last_status records the failing code.
    assert.equal(tryWords(packed.words), HIT_CORE_STATUS.OK);
    assert.equal(mutated((w) => { w[0] = 7; }), HIT_CORE_STATUS.HIT1_BAD_MAGIC);
    assert.equal(ex.air_hit_last_status(handle), HIT_CORE_STATUS.HIT1_BAD_MAGIC);
    assert.equal(ex.air_hit_test(handle, 50, 25, 0), HIT_CORE_STATUS.OK, 'previous scene survives failed set_scene');
    assert.equal(ex.air_hit_hit_count(handle), 1);
  } finally {
    ex.air_hit_session_free(handle);
  }

  // Adapter turns the same rejections into typed HitCoreAdapterError and
  // clears its scene so a rejected scene is never testable.
  const adapter = newAdapter();
  try {
    const badRow = new Uint32Array(128);
    badRow[0] = 4;
    badRow[1] = 2;
    const rb = { nodeType: 1, tagName: 'DIV', id: 'b', childNodes: [], _rect: { x: 0, y: 0, width: 50, height: 50 }, styleRecordV2: badRow };
    assert.throws(
      () => adapter.setScene(doc([rb]), { getLayoutOf: layoutOf }),
      (err) => err.code === HIT_CORE_ADAPTER_ERROR.SCENE_REJECTED
        && err.status === HIT_CORE_STATUS.HIT1_BAD_ROW
        && err.statusName === 'HIT1_BAD_ROW',
    );
    assert.throws(
      () => adapter.testAt(50, 50),
      (err) => err.code === HIT_CORE_ADAPTER_ERROR.NO_SCENE,
      'rejected scene leaves adapter without a scene',
    );
    assert.throws(
      () => adapter.setScene(null),
      (err) => err.code === HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    );
  } finally {
    adapter.dispose();
  }
});

test('KT16-12 adapter fault injection on non-writable wasm exports: typed errors, never silent success', () => {
  const d = doc([el('r', { x: 0, y: 0, width: 100, height: 100 }, { borderRadius: '30px' })]);
  const layout = layoutOf;

  // Direct assignment to the wasm export table throws in strict mode; the
  // adapter accepts a plain wrapper object as the injected exports binding.
  assert.throws(() => { CORE.exports.air_hit_test = () => 0; }, TypeError, 'wasm export table is non-writable');

  // 1. set_scene rejection -> SCENE_REJECTED (status 15), adapter clears scene.
  {
    const adapter = createHitCoreAdapter({ core: { exports: wrappedExports({ air_hit_set_scene: () => HIT_CORE_STATUS.HIT1_BAD_ROW }), memory: CORE.exports.memory } });
    try {
      assert.throws(
        () => adapter.setScene(d, { getLayoutOf: layout }),
        (err) => err.code === HIT_CORE_ADAPTER_ERROR.SCENE_REJECTED && err.status === 15,
      );
      assert.throws(
        () => adapter.testAt(50, 50),
        (err) => err.code === HIT_CORE_ADAPTER_ERROR.NO_SCENE,
      );
    } finally {
      adapter.dispose();
    }
  }

  // 2. air_hit_test non-zero status -> TEST_REJECTED (status 4).
  {
    const adapter = createHitCoreAdapter({ core: { exports: wrappedExports({ air_hit_test: () => HIT_CORE_STATUS.NON_FINITE_POINT }), memory: CORE.exports.memory } });
    try {
      adapter.setScene(d, { getLayoutOf: layout });
      for (const call of [
        () => adapter.testAt(50, 50),
        () => adapter.hitTestDocument({ doc: d, x: 50, y: 50, getLayoutOf: layout }),
        () => adapter.collectHitElementsAtPoint(d, 50, 50),
      ]) {
        assert.throws(call, (err) => err.code === HIT_CORE_ADAPTER_ERROR.TEST_REJECTED && err.status === 4);
      }
    } finally {
      adapter.dispose();
    }
  }

  // 3. last_status disagreement after air_hit_test -> MALFORMED_OUTPUT.
  {
    let testRan = false;
    const adapter = createHitCoreAdapter({
      core: {
        exports: wrappedExports({
          air_hit_last_status: (...args) => (testRan ? HIT_CORE_STATUS.NO_SCENE : CORE.exports.air_hit_last_status.apply(CORE.exports, args)),
        }),
        memory: CORE.exports.memory,
      },
    });
    try {
      adapter.setScene(d, { getLayoutOf: layout });
      testRan = true;
      assert.throws(
        () => adapter.testAt(50, 50),
        (err) => err.code === HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT && err.status === HIT_CORE_STATUS.NO_SCENE,
      );
    } finally {
      adapter.dispose();
    }
  }

  // 4. Result-row validation: out-of-range hit count, misaligned hits ptr,
  //    empty path with a hit, misaligned path ptr -> MALFORMED_OUTPUT.
  const malformedCases = [
    ['hit_count out of range', { air_hit_hit_count: () => 999 }],
    ['hits_ptr misaligned', { air_hit_hits_ptr: (...args) => CORE.exports.air_hit_hits_ptr.apply(CORE.exports, args) + 2 }],
    ['path_count zero with hits', { air_hit_path_count: () => 0 }],
    ['path_ptr misaligned', { air_hit_path_ptr: (...args) => CORE.exports.air_hit_path_ptr.apply(CORE.exports, args) + 2 }],
  ];
  for (const [label, overrides] of malformedCases) {
    const adapter = createHitCoreAdapter({ core: { exports: wrappedExports(overrides), memory: CORE.exports.memory } });
    try {
      adapter.setScene(d, { getLayoutOf: layout });
      assert.throws(
        () => adapter.testAt(50, 50),
        (err) => err.code === HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
        `${label} must throw MALFORMED_OUTPUT`,
      );
    } finally {
      adapter.dispose();
    }
  }

  // 5. A throwing export -> EXPORT_CALL_FAILED.
  {
    const adapter = createHitCoreAdapter({
      core: { exports: wrappedExports({ air_hit_test: () => { throw new Error('fault'); } }), memory: CORE.exports.memory },
    });
    try {
      adapter.setScene(d, { getLayoutOf: layout });
      assert.throws(
        () => adapter.testAt(50, 50),
        (err) => err.code === HIT_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED && err.exportName === 'air_hit_test',
      );
    } finally {
      adapter.dispose();
    }
  }

  // 6. Staging pointer 0 -> STAGING_FAILED.
  {
    const adapter = createHitCoreAdapter({ core: { exports: wrappedExports({ air_hit_input_ensure: () => 0 }), memory: CORE.exports.memory } });
    try {
      assert.throws(
        () => adapter.setScene(d, { getLayoutOf: layout }),
        (err) => err.code === HIT_CORE_ADAPTER_ERROR.STAGING_FAILED && err.exportName === 'air_hit_input_ensure' && err.ptr === 0,
      );
    } finally {
      adapter.dispose();
    }
  }

  // 7. Binding validation: missing exports, wrong core/hit ABI, missing
  //    CAP_HIT_TEST, capabilities mismatch, memory mismatch, invalid options.
  {
    const missing = wrappedExports({});
    delete missing.air_hit_test;
    assert.throws(
      () => createHitCoreAdapter({ core: { exports: missing, memory: CORE.exports.memory } }),
      (err) => err.code === HIT_CORE_ADAPTER_ERROR.MISSING_EXPORTS && err.missing.includes('air_hit_test'),
    );
    assert.throws(
      () => createHitCoreAdapter({ core: { exports: wrappedExports({ air_core_abi_version: () => 4 }), memory: CORE.exports.memory } }),
      (err) => err.code === HIT_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH,
    );
    assert.throws(
      () => createHitCoreAdapter({ core: { exports: wrappedExports({ air_hit_abi_version: () => 2 }), memory: CORE.exports.memory } }),
      (err) => err.code === HIT_CORE_ADAPTER_ERROR.HIT_ABI_VERSION_MISMATCH,
    );
    assert.throws(
      () => createHitCoreAdapter({ core: { exports: wrappedExports({ air_core_capabilities: () => 0x7ffffffe & ~0x100 }), memory: CORE.exports.memory } }),
      (err) => err.code === HIT_CORE_ADAPTER_ERROR.CAPABILITY_MISSING,
    );
    assert.throws(
      () => createHitCoreAdapter({ core: { exports: wrappedExports({}), memory: CORE.exports.memory, capabilities: 0x7ffffffe & ~0x100 } }),
      (err) => err.code === HIT_CORE_ADAPTER_ERROR.CAPABILITIES_MISMATCH,
    );
    assert.throws(
      () => createHitCoreAdapter({ core: { exports: wrappedExports({}), memory: { buffer: new ArrayBuffer(8) } } }),
      (err) => err.code === HIT_CORE_ADAPTER_ERROR.MEMORY_MISMATCH,
    );
    assert.throws(
      () => createHitCoreAdapter({ core: { exports: wrappedExports({}), memory: { buffer: 5 } } }),
      (err) => err.code === HIT_CORE_ADAPTER_ERROR.MEMORY_INVALID,
    );
    assert.throws(
      () => createHitCoreAdapter({ core: { exports: wrappedExports({ air_hit_session_new: () => 0 }), memory: CORE.exports.memory } }),
      (err) => err.code === HIT_CORE_ADAPTER_ERROR.SESSION_ALLOC_FAILED,
    );
    assert.throws(() => createHitCoreAdapter(null), (err) => err.code === HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS);
    assert.throws(() => createHitCoreAdapter({}), (err) => err.code === HIT_CORE_ADAPTER_ERROR.CORE_REQUIRED);
  }

  // 8. Invalid point coordinates and live-scene staleness fail closed.
  {
    const adapter = newAdapter();
    try {
      assert.throws(() => adapter.testAt(50, 50), (err) => err.code === HIT_CORE_ADAPTER_ERROR.NO_SCENE);
      const info = adapter.setScene(d, { getLayoutOf: layout });
      assert.throws(
        () => adapter.testAt(NaN, 0),
        (err) => err.code === HIT_CORE_ADAPTER_ERROR.TEST_REJECTED && err.status === HIT_CORE_STATUS.NON_FINITE_POINT,
      );
      assert.throws(
        () => adapter.testAt(0, Infinity),
        (err) => err.code === HIT_CORE_ADAPTER_ERROR.TEST_REJECTED && err.status === HIT_CORE_STATUS.NON_FINITE_POINT,
      );
      assert.throws(
        () => adapter.testAt(50, 50, { expectedToken: `${info.token}-stale` }),
        (err) => err.code === HIT_CORE_ADAPTER_ERROR.STALE_SCENE,
      );
      // Mutating the live layout invalidates the uploaded scene token.
      const r = d.childNodes[0];
      const original = r._rect;
      r._rect = { x: 0, y: 0, width: 80, height: 100 };
      try {
        assert.throws(
          () => adapter.testAt(50, 50, { doc: d, getLayoutOf: layout }),
          (err) => err.code === HIT_CORE_ADAPTER_ERROR.STALE_SCENE && err.sceneToken === info.token,
        );
      } finally {
        r._rect = original;
      }
      // Invalid hitTestDocument / collect inputs throw typed INVALID_OPTIONS (never silent miss).
      for (const call of [
        () => adapter.hitTestDocument(null),
        () => adapter.hitTestDocument({}),
        () => adapter.hitTestDocument({ doc: d, x: NaN, y: 0, getLayoutOf: layout }),
        () => adapter.collectHitElementsAtPoint(d, NaN, 0),
        () => adapter.collectHitElementsAtPoint(null, 0, 0),
      ]) {
        assert.throws(call, (err) => err.code === HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS);
      }
    } finally {
      adapter.dispose();
    }
    // Disposed adapter rejects every operation.
    for (const call of [
      () => adapter.setScene(d, { getLayoutOf: layout }),
      () => adapter.testAt(50, 50),
      () => adapter.hitTestDocument({ doc: d, x: 50, y: 50, getLayoutOf: layout }),
      () => adapter.collectHitElementsAtPoint(d, 50, 50),
    ]) {
      assert.throws(call, (err) => err.code === HIT_CORE_ADAPTER_ERROR.DISPOSED);
    }
    assert.equal(adapter.dispose(), false, 'second dispose returns false');
  }

  // 9. Bridge with a faulted core never reports a hit and increments
  //    hitTestErrors; without a core the bridge fails closed too.
  {
    const faultedCore = { exports: wrappedExports({ air_hit_test: () => HIT_CORE_STATUS.NON_FINITE_POINT }), memory: CORE.exports.memory };
    const bridge = createAirInputBridge({ doc: d, core: faultedCore, getLayoutOf: layout });
    try {
      // ADR-037: typed kernel fault is recorded into hitTestErrors + lastHitTestError
      // AND thrown fail-closed (never silently swallowed into a miss).
      assert.throws(() => {
        bridge.handleInput({ type: 'pointerdown', x: 50, y: 50, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 1000 });
      }, (err) => {
        assert.equal(err.name, 'AirInputBridgeError');
        assert.equal(err.code, 'AIR_INPUT_HIT_TEST_FAILED');
        assert.ok(err.cause, 'typed cause preserved');
        return true;
      });
      const stats = bridge.getState().stats;
      assert.equal(stats.hitTests, 1);
      assert.equal(stats.hits, 0, 'faulted kernel must not report a hit');
      assert.equal(stats.hitTestErrors, 1, 'fault increments hitTestErrors');
      assert.ok(stats.lastHitTestError && stats.lastHitTestError.code === 'AIR_INPUT_HIT_TEST_FAILED');
      assert.ok(stats.lastError === stats.lastHitTestError, 'typed error recorded in lastError channel');
    } finally {
      bridge.dispose();
    }
    const unbound = createAirInputBridge({ doc: d, getLayoutOf: layout });
    try {
      unbound.handleInput({ type: 'pointerdown', x: 50, y: 50, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 1000 });
      const stats = unbound.getState().stats;
      assert.equal(stats.hitTests, 1);
      assert.equal(stats.hits, 0);
      assert.equal(stats.hitTestErrors, 1, 'unbound core fails closed as an error');
    } finally {
      unbound.dispose();
    }
  }

  // 10. Bridge with the real core counts hits/misses through the kernel.
  {
    const bridge = createAirInputBridge({ doc: d, core: CORE, getLayoutOf: layout });
    try {
      bridge.handleInput({ type: 'pointerdown', x: 50, y: 50, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 1000 });
      bridge.handleInput({ type: 'pointerdown', x: 5, y: 5, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 1100 });
      const stats = bridge.getState().stats;
      assert.equal(stats.hitTests, 2);
      assert.equal(stats.hits, 1, 'center hits the rounded node');
      assert.equal(stats.misses, 1, 'cut corner misses');
      assert.equal(stats.hitTestErrors, 0);
    } finally {
      bridge.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// 12. Hygiene: module/source checks
// ---------------------------------------------------------------------------

test('KT16-13 hygiene: production hit path is kernel-backed and test file stays LF-only', () => {
  const adapterSrc = readFileSync(join(REPO_ROOT, 'src', 'air-input', 'hit-core-adapter.mjs'), 'utf8');
  const packSrc = readFileSync(join(REPO_ROOT, 'src', 'air-input', 'hit1-pack.mjs'), 'utf8');
  const bridgeSrc = readFileSync(join(REPO_ROOT, 'src', 'air-input', 'bridge.mjs'), 'utf8');
  const testSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

  // The production adapter/packer/bridge import only their explicit
  // allowlisted modules; the kernel is the only authority.
  const MODULE_IMPORT_ALLOWLISTS = new Map([
    ['hit-core-adapter.mjs', new Set([
      '../air-kernel-core/core-loader.mjs',
      './hit1-pack.mjs',
    ])],
    ['hit1-pack.mjs', new Set([
      '../air-contracts/style-contract.mjs',
      '../air-contracts/style-record-v2.mjs',
      '../air-contracts/border-radius-geom.mjs',
      './geometry.mjs',
      './transform.mjs',
    ])],
    ['bridge.mjs', new Set([
      '../air-vnode/events.mjs',
      '../air-contracts/style-contract.mjs',
      '../air-contracts/style-record-v2.mjs',
      './geometry.mjs',
      './hit1-pack.mjs',
      './hit-core-adapter.mjs',
      './focus.mjs',
    ])],
  ]);
  const collectImportSpecifiers = (source) => {
    const specs = [];
    for (const match of source.matchAll(/^\s*(?:import|export)\s+(?:[\w*\s{},$]+)\s+from\s+['"]([^'"]+)['"]/gm)) specs.push(match[1]);
    for (const match of source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) specs.push(match[1]);
    for (const match of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(match[1]);
    return specs;
  };
  const isAllowlistedSpecifier = (allowed, specifier) => allowed.has(specifier);
  for (const [name, src] of [['hit-core-adapter.mjs', adapterSrc], ['hit1-pack.mjs', packSrc], ['bridge.mjs', bridgeSrc]]) {
    assert.equal(src.includes('\r'), false, `${name} uses LF line endings`);
    assert.ok(src.endsWith('\n'), `${name} ends with a newline`);
    const allowed = MODULE_IMPORT_ALLOWLISTS.get(name);
    assert.ok(allowed instanceof Set, `${name} allowlist present`);
    const specs = collectImportSpecifiers(src);
    assert.ok(specs.length > 0, `${name} has import specifiers`);
    assert.deepEqual([...new Set(specs)].sort(), [...allowed].sort(), `${name} imports equal the allowlist`);
    for (const spec of specs) {
      assert.ok(isAllowlistedSpecifier(allowed, spec), `${name} import ${spec} is outside the allowlist`);
    }
    assert.equal(
      isAllowlistedSpecifier(allowed, './evil-external-value-parser.mjs'),
      false,
      `${name} mutation self-check rejects an unknown external value parser`,
    );
    assert.doesNotMatch(src, new RegExp(['Style', 'Resolver'].join('')), `${name} must not reference the JS style resolver`);
  }
  // The adapter binds the exact air_hit_* namespace exports.
  for (const name of ['air_hit_abi_version', 'air_hit_session_new', 'air_hit_set_scene', 'air_hit_test', 'air_hit_input_ensure', 'air_hit_hits_ptr', 'air_hit_path_ptr']) {
    assert.ok(adapterSrc.includes(name), `adapter references ${name}`);
  }
  // The bridge resolves hit tests through the adapter (no inline JS fallback).
  assert.ok(bridgeSrc.includes('createHitCoreAdapter'), 'bridge uses the kernel adapter');
  assert.ok(bridgeSrc.includes('hitTestErrors'), 'bridge tracks kernel hit errors');

  // This test file: LF-only, ends with newline, no CR, imports strictly the
  // allowlisted modules (an unknown oracle specifier is rejected).
  assert.equal(testSrc.includes('\r'), false, 'test file uses LF line endings');
  assert.ok(testSrc.endsWith('\n'), 'test file ends with a newline');
  const TEST_IMPORT_ALLOWLIST = new Set([
    'node:test',
    'node:assert/strict',
    'node:fs',
    'node:path',
    'node:url',
    '../../src/air-kernel-core/core-loader.mjs',
    '../../src/air-input/hit-core-adapter.mjs',
    '../../src/air-input/hit1-pack.mjs',
    '../../src/air-input/bridge.mjs',
  ]);
  const testSpecs = collectImportSpecifiers(testSrc);
  assert.deepEqual([...new Set(testSpecs)].sort(), [...TEST_IMPORT_ALLOWLIST].sort(), 'test imports equal the allowlist');
  for (const spec of testSpecs) {
    assert.ok(isAllowlistedSpecifier(TEST_IMPORT_ALLOWLIST, spec), `test import ${spec} is outside the allowlist`);
  }
  assert.equal(
    isAllowlistedSpecifier(TEST_IMPORT_ALLOWLIST, './evil-external-value-parser.mjs'),
    false,
    'mutation self-check: test allowlist rejects an unknown external value parser',
  );
  const forbiddenClass = ['Style', 'Resolver'].join('');
  assert.equal(testSrc.includes(forbiddenClass), false, `test must not reference ${forbiddenClass}`);

  // The committed dist artifact is the one the adapter binds.
  assert.equal(CORE.exports.air_hit_abi_version(), 1);
  assert.equal(CORE.capabilities, 0x7ffffffe);
  assert.equal(HIT_CORE_STATUS.OK, 0);
  assert.equal(HIT_CORE_STATUS.HIT1_NON_FINITE_GEOMETRY, 16);
  assert.equal(HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT, 'HIT_CORE_ADAPTER_MALFORMED_OUTPUT');
});
