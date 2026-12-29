/**
 * M180: audit-font-shaper input staging moved from the crate-local `Engine`
 * `Vec<u8>` to the shared `audit-arena` singleton Font slot (slot 0, 64-byte
 * aligned, 64 MiB fail-closed total cap). `fs_input_capacity()` now reports the
 * high-water slot capacity (>= requested, 64-byte aligned) and
 * `fs_input_ensure_capacity()` returns 0 fail-closed above the cap. Covers the
 * raw ABI, the canonical core adapter, the authority profile and the legacy
 * shaper profile (capacity/null-pointer/pointer-mismatch checks and memory
 * view refresh after growth).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  FONT_CORE_ERROR,
  FontCoreAdapterError,
  createFontCoreAdapter,
} from '../../src/air-font/font-core-adapter.mjs';
import {
  FONT_AUTHORITY_ERROR,
  FontShaperAuthorityError,
  createFontShaperAuthority,
} from '../../src/air-font/font-shaper-authority.mjs';
import {
  FONT_SHAPER_ERROR,
  FontShaperError,
  createFontShaper,
} from '../../src/air-font/font-shaper.mjs';
import { buildMinimalTtf } from './fixture.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url)),
);
const ARENA_MAX_BYTES = 64 * 1024 * 1024;
const SLOT_ALIGN = 64;

function freshExports() {
  return new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
}

function funcsOnly(exportsObj) {
  const out = {};
  for (const key of Object.keys(exportsObj)) {
    if (key === 'memory') continue;
    const value = exportsObj[key];
    out[key] = typeof value === 'function' ? value.bind(exportsObj) : value;
  }
  return out;
}

function closeTo(actual, expected, epsilon = 1e-4) {
  assert.ok(Number.isFinite(actual), `expected finite number, got ${String(actual)}`);
  assert.ok(Math.abs(actual - expected) <= epsilon, `expected ${actual} within ${epsilon} of ${expected}`);
}

test('M180 raw ABI: Font slot staging is 64-byte aligned with high-water capacity and fail-closed over-cap', () => {
  const ex = freshExports();

  const zero = ex.fs_input_ensure_capacity(0);
  assert.notEqual(zero, 0, 'zero-length staging returns the Font slot base');
  assert.equal(zero % SLOT_ALIGN, 0);
  assert.equal(ex.fs_input_ptr(), zero);
  assert.equal(ex.fs_input_capacity(), 0);

  const staged = ex.fs_input_ensure_capacity(100);
  assert.equal(staged, ex.fs_input_ptr());
  assert.equal(staged % SLOT_ALIGN, 0);
  const cap100 = ex.fs_input_capacity() >>> 0;
  assert.ok(cap100 >= 100, `capacity ${cap100} must cover 100 bytes`);
  assert.equal(cap100 % SLOT_ALIGN, 0);

  // Repeat/smaller staging resets only the Font cursor: slot base and
  // high-water capacity stay put instead of growing without bound.
  for (let i = 0; i < 8; i += 1) {
    assert.equal(ex.fs_input_ensure_capacity(100), staged);
  }
  assert.equal(ex.fs_input_capacity() >>> 0, cap100);
  assert.equal(ex.fs_input_ensure_capacity(16), staged);
  assert.equal(ex.fs_input_capacity() >>> 0, cap100);
  assert.equal(ex.fs_input_capacity() % SLOT_ALIGN, 0);

  // Growing the slot keeps the 64-byte alignment and the high-water capacity
  // tracked through fs_input_ptr / fs_input_capacity.
  const large = ex.fs_input_ensure_capacity(1 << 20);
  assert.equal(large, ex.fs_input_ptr());
  assert.equal(large % SLOT_ALIGN, 0);
  const capLarge = ex.fs_input_capacity() >>> 0;
  assert.ok(capLarge >= (1 << 20));
  assert.equal(capLarge % SLOT_ALIGN, 0);

  // Over the 64 MiB arena cap: fail closed with 0, capacity/base/memory
  // untouched.
  const ptrBefore = ex.fs_input_ptr();
  const capBefore = ex.fs_input_capacity() >>> 0;
  const memBefore = ex.memory.buffer.byteLength;
  assert.equal(ex.fs_input_ensure_capacity(ARENA_MAX_BYTES + 1), 0);
  assert.equal(ex.fs_input_ptr(), ptrBefore);
  assert.equal(ex.fs_input_capacity() >>> 0, capBefore);
  assert.equal(ex.memory.buffer.byteLength, memBefore, 'over-cap staging must not grow wasm memory');

  // The slot remains usable after the refused over-cap request.
  assert.equal(ex.fs_input_ensure_capacity(32), ptrBefore);
  assert.equal(ex.fs_input_ptr(), ptrBefore);
  assert.equal(ex.fs_input_capacity() >>> 0, capBefore);
});

test('M180 core adapter: high-water capacity staging, over-cap and null-pointer fail closed', () => {
  const ex = freshExports();
  const adapter = createFontCoreAdapter(ex);
  const font = buildMinimalTtf();

  const staged = adapter.stageInput(font);
  assert.equal(staged.byteLength, font.byteLength);
  assert.equal(adapter.inputPtr(), staged.ptr);
  assert.equal(staged.ptr % SLOT_ALIGN, 0);
  assert.ok(adapter.inputCapacity() >= font.byteLength, 'high-water capacity covers the staged font');
  assert.equal(adapter.inputCapacity() % SLOT_ALIGN, 0);
  assert.deepEqual(adapter.parseFace(0, 16), { ok: true, status: 0, faceIndex: 0, fontSizePx: 16 });
  assert.equal(adapter.unitsPerEm(), 1000);

  // Real over-cap staging request fails closed with typed INPUT_CAPACITY
  // (ensure returns 0 and the Font slot capacity stays below the request).
  const capBefore = adapter.inputCapacity();
  const ptrBefore = adapter.inputPtr();
  assert.throws(
    () => adapter.ensureInputCapacity(ARENA_MAX_BYTES + 1),
    (err) => {
      assert.ok(err instanceof FontCoreAdapterError);
      assert.equal(err.code, FONT_CORE_ERROR.INPUT_CAPACITY_SHORT);
      assert.equal(err.requested, ARENA_MAX_BYTES + 1);
      assert.equal(err.capacity, capBefore);
      assert.equal(err.pointer, 0);
      return true;
    },
  );
  assert.equal(adapter.inputCapacity(), capBefore, 'refused over-cap request leaves capacity unchanged');
  assert.equal(adapter.inputPtr(), ptrBefore, 'refused over-cap request leaves the slot base unchanged');
  // The staged font survived the refused request and still parses.
  assert.deepEqual(adapter.parseFace(0, 16), { ok: true, status: 0, faceIndex: 0, fontSizePx: 16 });

  // Zero-length staging is accepted at the non-null slot base.
  const empty = adapter.stageInput(new Uint8Array(0));
  assert.equal(empty.byteLength, 0);
  assert.notEqual(empty.ptr, 0);
  assert.equal(empty.ptr % SLOT_ALIGN, 0);

  // A null pointer returned with sufficient capacity fails closed before any write.
  const nullFuncs = funcsOnly(ex);
  nullFuncs.fs_input_ensure_capacity = () => 0;
  nullFuncs.fs_input_capacity = () => 4096;
  const nullAdapter = createFontCoreAdapter({ fontExports: nullFuncs, memory: ex.memory });
  assert.throws(
    () => nullAdapter.stageInput(new Uint8Array(8)),
    (err) => {
      assert.ok(err instanceof FontCoreAdapterError);
      assert.equal(err.code, FONT_CORE_ERROR.MEMORY_OUT_OF_BOUNDS);
      assert.equal(err.reason, 'null-pointer');
      assert.equal(err.pointer, 0);
      return true;
    },
  );

  assert.equal(adapter.dispose(), true);
});

test('M180 authority profile: high-water capacity, over-cap and null-pointer fail closed', () => {
  const ex = freshExports();
  const authority = createFontShaperAuthority(ex);
  const font = buildMinimalTtf();

  const metrics = authority.parseFace(font, { fontSizePx: 20 });
  assert.equal(metrics.unitsPerEm, 1000);
  const capacity = ex.fs_input_capacity() >>> 0;
  assert.ok(capacity >= font.byteLength, 'high-water Font slot capacity covers the parsed font');
  assert.equal(capacity % SLOT_ALIGN, 0);
  const ptr = ex.fs_input_ptr() >>> 0;
  assert.notEqual(ptr, 0);
  assert.equal(ptr % SLOT_ALIGN, 0);
  closeTo(authority.getAdvance(65), 12);

  // Capacity short (the fail-closed signal for an over-cap staging request):
  // typed INPUT_CAPACITY before any write or parse.
  const shortFuncs = funcsOnly(ex);
  shortFuncs.fs_input_ensure_capacity = () => 0;
  shortFuncs.fs_input_capacity = () => 0;
  const shortAuthority = createFontShaperAuthority({ fontExports: shortFuncs, memory: ex.memory });
  assert.throws(
    () => shortAuthority.parseFace(font, { fontSizePx: 16 }),
    (err) => {
      assert.ok(err instanceof FontShaperAuthorityError);
      assert.equal(err.code, FONT_AUTHORITY_ERROR.INPUT_CAPACITY);
      assert.equal(err.requested, font.byteLength);
      assert.equal(err.capacity, 0);
      return true;
    },
  );
  assert.equal(shortAuthority.hasFace, false);

  // Null pointer returned by ensure with sufficient reported capacity fails
  // closed with a typed INPUT_OUT_OF_RANGE null-pointer error before write.
  const nullFuncs = funcsOnly(ex);
  nullFuncs.fs_input_ensure_capacity = () => 0;
  nullFuncs.fs_input_capacity = () => 4096;
  const nullAuthority = createFontShaperAuthority({ fontExports: nullFuncs, memory: ex.memory });
  assert.throws(
    () => nullAuthority.parseFace(font, { fontSizePx: 16 }),
    (err) => {
      assert.ok(err instanceof FontShaperAuthorityError);
      assert.equal(err.code, FONT_AUTHORITY_ERROR.INPUT_OUT_OF_RANGE);
      assert.equal(err.reason, 'null-pointer');
      assert.equal(err.ensurePtr, 0);
      assert.equal(err.length, font.byteLength);
      return true;
    },
  );
  assert.equal(nullAuthority.hasFace, false);
  assert.equal(nullAuthority.getCapabilities().hasFace, false);
});

test('M180 shaper raw-exports staging: capacity-short, null-pointer and pointer-mismatch fail closed', () => {
  const ex = freshExports();
  const font = buildMinimalTtf();

  // Sanity: real wasm raw exports stage through the arena Font slot.
  const shaper = createFontShaper({ exports: ex });
  const face = shaper.openFace(font, { family: 'F', fontSizePx: 16 });
  assert.ok((ex.fs_input_capacity() >>> 0) >= font.byteLength);
  assert.equal((ex.fs_input_capacity() >>> 0) % SLOT_ALIGN, 0);
  assert.notEqual(ex.fs_input_ptr() >>> 0, 0);
  closeTo(shaper.getAdvance(face, 65), 9.6);

  // Capacity short (over-cap fail-closed signal) surfaces as FontShaperError.
  {
    const funcs = funcsOnly(ex);
    funcs.fs_input_ensure_capacity = () => 0;
    funcs.fs_input_ptr = () => 0;
    funcs.fs_input_capacity = () => 16;
    const shortShaper = createFontShaper({ exports: { ...funcs, memory: ex.memory } });
    assert.throws(
      () => shortShaper.openFace(font, { family: 'S', fontSizePx: 16 }),
      (err) => {
        assert.ok(err instanceof FontShaperError);
        assert.equal(err.code, FONT_SHAPER_ERROR.WASM_INSTANTIATE_FAILED);
        assert.equal(err.reason, 'capacity-short');
        assert.equal(err.capacity, 16);
        assert.equal(err.requested, font.byteLength);
        return true;
      },
    );
  }

  // Null input pointer with adequate capacity is rejected before any write.
  {
    const funcs = funcsOnly(ex);
    funcs.fs_input_ensure_capacity = () => 0;
    funcs.fs_input_ptr = () => 0;
    funcs.fs_input_capacity = () => 4096;
    const nullShaper = createFontShaper({ exports: { ...funcs, memory: ex.memory } });
    assert.throws(
      () => nullShaper.openFace(font, { family: 'N', fontSizePx: 16 }),
      (err) => {
        assert.ok(err instanceof FontShaperError);
        assert.equal(err.code, FONT_SHAPER_ERROR.WASM_INSTANTIATE_FAILED);
        assert.equal(err.reason, 'null-pointer');
        assert.equal(err.ptr, 0);
        assert.equal(err.requested, font.byteLength);
        return true;
      },
    );
  }

  // ensure pointer and fs_input_ptr disagreement fails closed.
  {
    const funcs = funcsOnly(ex);
    funcs.fs_input_ensure_capacity = () => 256;
    funcs.fs_input_ptr = () => 512;
    funcs.fs_input_capacity = () => 4096;
    const mismatchShaper = createFontShaper({ exports: { ...funcs, memory: ex.memory } });
    assert.throws(
      () => mismatchShaper.openFace(font, { family: 'M', fontSizePx: 16 }),
      (err) => {
        assert.ok(err instanceof FontShaperError);
        assert.equal(err.code, FONT_SHAPER_ERROR.WASM_INSTANTIATE_FAILED);
        assert.equal(err.reason, 'pointer-mismatch');
        assert.equal(err.ensurePtr, 256);
        assert.equal(err.inputPtr, 512);
        return true;
      },
    );
  }
});

test('M180 shaper raw-exports staging refreshes the memory view when arena growth detaches the buffer', () => {
  const ex = freshExports();
  const font = buildMinimalTtf();
  const wrapped = funcsOnly(ex);
  wrapped.memory = ex.memory;
  const realEnsure = ex.fs_input_ensure_capacity.bind(ex);
  const oldBuffer = ex.memory.buffer;
  let grew = false;
  wrapped.fs_input_ensure_capacity = (n) => {
    const ptr = realEnsure(n);
    if (!grew) {
      grew = true;
      ex.memory.grow(1);
    }
    return ptr;
  };

  const shaper = createFontShaper({ exports: wrapped });
  const face = shaper.openFace(font, { family: 'G', fontSizePx: 16 });
  assert.equal(grew, true, 'staging grew wasm memory');
  assert.equal(ex.memory.buffer === oldBuffer, false, 'memory.buffer was refreshed after growth');
  assert.equal(oldBuffer.byteLength, 0, 'pre-growth buffer is detached');
  closeTo(shaper.getAdvance(face, 65), 9.6);
  closeTo(shaper.getAdvance(face, 86), 9.92);
  assert.equal(shaper.checkShaping(face, 'AV').ok, true);
});
