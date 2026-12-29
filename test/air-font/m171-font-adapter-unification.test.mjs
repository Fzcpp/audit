// M171: canonical fs_* adapter unification parity coverage.
// The canonical font-core-adapter.mjs owns binding validation, staging,
// output reads and typed native-result checks; font-shaper.mjs and
// font-shaper-authority.mjs delegate to it. These tests pin that the unified
// surface stays behavior-identical (metrics/advances/kerns/provider, capacity
// and pointer checks, skip-copy invariant) and that staging code lives only in
// the canonical module.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import * as airFont from '../../src/air-font/index.mjs';
import * as coreAdapterModule from '../../src/air-font/font-core-adapter.mjs';
import {
  createFontCoreAdapter,
  resolveFontCoreAdapter,
  isFontCoreAdapter,
  FontCoreAdapterError,
  FONT_CORE_ERROR,
  FONT_CORE_REQUIRED_FUNCTIONS,
} from '../../src/air-font/font-core-adapter.mjs';
import {
  AirFontShaper,
  FontShaperError,
  FONT_SHAPER_ERROR,
  createFontShaper,
  createFontShaperAsync,
  createFontMetricsProvider,
} from '../../src/air-font/font-shaper.mjs';
import {
  createFontShaperAuthority,
} from '../../src/air-font/font-shaper-authority.mjs';
import { buildMinimalTtf } from './fixture.mjs';
import { buildCustomTtf } from './ttf-builder.mjs';

const WASM_URL = new URL('../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url);
const WASM_BYTES = new Uint8Array(fs.readFileSync(WASM_URL));

function freshExports() {
  return new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
}

function wrapCounting(exportsObj, counters) {
  const wrapped = {};
  for (const key of Object.keys(exportsObj)) {
    const value = exportsObj[key];
    if (key === 'fs_input_ensure_capacity') {
      wrapped[key] = (...args) => {
        counters.ensure += 1;
        return value.apply(exportsObj, args);
      };
    } else if (key === 'fs_parse_face') {
      wrapped[key] = (...args) => {
        counters.parse += 1;
        return value.apply(exportsObj, args);
      };
    } else if (typeof value === 'function') {
      wrapped[key] = value.bind(exportsObj);
    } else {
      wrapped[key] = value;
    }
  }
  return wrapped;
}

test('M171 index.mjs exports the canonical font-core adapter surface without leaking internals', () => {
  const surface = [
    'FONT_CORE_NAMESPACE',
    'FONT_CORE_ABI_VERSION',
    'FONT_CORE_CAPABILITY',
    'FONT_CORE_KNOWN_CAPABILITIES',
    'FONT_CORE_REQUIRED_FUNCTIONS',
    'FONT_CORE_REQUIRED_EXPORTS',
    'FONT_CORE_PARSE_STATUS',
    'FONT_CORE_GLYPH_BBOX_STATUS',
    'FONT_CORE_SHAPING',
    'FONT_CORE_ERROR',
    'FontCoreAdapterError',
    'createFontCoreAdapter',
    'resolveFontCoreAdapter',
    'isFontCoreAdapter',
  ];
  for (const name of surface) {
    assert.ok(Object.prototype.hasOwnProperty.call(airFont, name), `index.mjs must export ${name}`);
    assert.equal(airFont[name], coreAdapterModule[name], `index.mjs ${name} must be the canonical export`);
  }
  assert.equal('FONT_ADAPTER_INTERNALS' in airFont, false, 'shared internals stay out of the public index surface');
  assert.equal(FONT_CORE_REQUIRED_FUNCTIONS.length, 15);
  assert.equal(airFont.createFontCoreAdapter, createFontCoreAdapter);
  assert.equal(airFont.resolveFontCoreAdapter, resolveFontCoreAdapter);
  assert.equal(airFont.isFontCoreAdapter, isFontCoreAdapter);
});

test('M171 canonical adapter and font-shaper authority agree on real wasm ABI results', () => {
  const font = buildCustomTtf({
    charAdvances: { A: 600, V: 620 },
    kernUnits: { '65,86': -50 },
    glyphBoxes: { A: [10, -20, 110, 80] },
  });
  const authority = createFontShaperAuthority(freshExports());
  const authorityMetrics = authority.parseFace(font, { fontSizePx: 20 });

  const adapter = createFontCoreAdapter(freshExports());
  const staged = adapter.stageInput(font);
  assert.equal(staged.byteLength, font.byteLength);
  assert.ok(adapter.inputCapacity() >= font.byteLength, 'Font slot capacity is high-water >= requested');
  assert.equal(adapter.inputCapacity() % 64, 0, 'Font slot capacity is 64-byte aligned');
  assert.deepEqual(adapter.parseFace(0, 20), { ok: true, status: 0, faceIndex: 0, fontSizePx: 20 });

  assert.equal(authorityMetrics.unitsPerEm, adapter.unitsPerEm());
  assert.equal(authorityMetrics.fontHash, adapter.fontHash());
  assert.equal(authorityMetrics.lineHeightPx, adapter.lineHeightPx());
  assert.equal(authority.ascenderPx(), Math.abs(adapter.ascenderPx()));
  assert.equal(authority.descenderPx(), Math.abs(adapter.descenderPx()));

  for (const cp of [65, 86, 32, 0x41, 0x4e2d, 0]) {
    assert.equal(authority.getAdvance(cp), adapter.advanceOf(cp), `advance parity U+${cp.toString(16)}`);
  }
  for (const [left, right] of [[65, 86], [86, 65], [65, 65], [32, 65]]) {
    assert.equal(authority.getKern(left, right), adapter.kernOf(left, right), `kern parity ${left},${right}`);
  }
  const cps = [65, 86, 0x4e2d, 32];
  const authorityBatch = authority.getAdvances(cps);
  const adapterBatch = adapter.fillAdvances(cps);
  assert.equal(authorityBatch.length, adapterBatch.length);
  for (let i = 0; i < cps.length; i += 1) {
    assert.equal(authorityBatch[i], adapterBatch[i], `batch advance parity index ${i}`);
  }

  const authorityShaping = authority.checkShaping('AV');
  const adapterShaping = adapter.checkShaping('AV');
  assert.equal(authorityShaping.ok, adapterShaping.ok);
  assert.equal(authorityShaping.code, adapterShaping.code);
  assert.equal(authorityShaping.reason, adapterShaping.reason);

  // Restage the font bytes because fillAdvances/checkShaping overwrite input.
  adapter.stageInput(font);
  adapter.parseFace(0, 20);
  const authorityBox = authority.glyphBBox(65);
  const adapterBox = adapter.glyphBBox(65);
  assert.equal(authorityBox.ok, true);
  assert.equal(authorityBox.bbox.xMin, adapterBox.xMin);
  assert.equal(authorityBox.bbox.yMin, adapterBox.yMin);
  assert.equal(authorityBox.bbox.xMax, adapterBox.xMax);
  assert.equal(authorityBox.bbox.yMax, adapterBox.yMax);

  // Missing outline fails closed on both surfaces with the same native status.
  const noOutlineAuth = createFontShaperAuthority(freshExports());
  noOutlineAuth.parseFace(buildMinimalTtf(), { fontSizePx: 20 });
  const noOutlineAdapter = createFontCoreAdapter(freshExports());
  noOutlineAdapter.stageInput(buildMinimalTtf());
  noOutlineAdapter.parseFace(0, 20);
  const authNoOutline = noOutlineAuth.glyphBBox(65);
  assert.equal(authNoOutline.ok, false);
  assert.equal(authNoOutline.code, 3);
  assert.throws(
    () => noOutlineAdapter.glyphBBox(65),
    (err) => err instanceof FontCoreAdapterError
      && err.code === FONT_CORE_ERROR.GLYPH_BBOX_FAILED
      && err.nativeCode === 3
      && err.bboxReason === 'no-outline',
  );
});

test('M171 AirFontShaper via canonical adapter matches raw exports for metrics/advances/kerns/provider', async () => {
  const font = buildCustomTtf({
    charAdvances: { A: 600, V: 620 },
    kernUnits: { '65,86': -50 },
    glyphBoxes: { A: [10, -20, 110, 80] },
  });
  const rawInstance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
  const rawShaper = new AirFontShaper(rawInstance.exports, {});
  assert.equal(rawShaper.adapter, null);

  const adapterInstance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
  const adapter = createFontCoreAdapter({ fontExports: adapterInstance.exports });
  assert.equal(isFontCoreAdapter(adapter), true);
  const wiredShaper = createFontShaper({ adapter, metricsCacheLimit: 4 });
  assert.ok(wiredShaper instanceof AirFontShaper);
  assert.equal(wiredShaper.adapter, adapter);
  assert.equal(wiredShaper.exports, adapterInstance.exports);
  assert.equal(wiredShaper.memory, adapterInstance.exports.memory);
  assert.equal(wiredShaper.metricsCacheLimit, 4);

  const faceRaw = rawShaper.openFace(font, { family: 'Parity', fontSizePx: 20 });
  const faceWired = wiredShaper.openFace(font, { family: 'Parity', fontSizePx: 20 });
  for (const field of ['faceIndex', 'family', 'fontFamily', 'weight', 'style', 'sizePx', 'fontSizePx', 'unitsPerEm', 'fontHash', 'ascent', 'descent', 'lineGap', 'lineHeightPx', 'variations', 'variationKey', 'wghtApplied']) {
    assert.deepEqual(faceWired[field], faceRaw[field], `openFace handle field ${field}`);
  }

  const mRaw = rawShaper.getMetrics(faceRaw);
  const mWired = wiredShaper.getMetrics(faceWired);
  assert.deepEqual(mWired, mRaw);
  assert.equal(mWired.fontHash, adapter.fontHash());

  for (const cp of [65, 86, 32, 0x4e2d, 0x1f600]) {
    assert.equal(wiredShaper.getAdvance(faceWired, cp), rawShaper.getAdvance(faceRaw, cp), `advance ${cp}`);
  }
  assert.equal(wiredShaper.getKern(faceWired, 65, 86), rawShaper.getKern(faceRaw, 65, 86));
  assert.deepEqual(
    Array.from(wiredShaper.getAdvances(faceWired, [65, 86, 0x4e2d])),
    Array.from(rawShaper.getAdvances(faceRaw, [65, 86, 0x4e2d])),
  );
  assert.deepEqual(
    wiredShaper.checkShaping(faceWired, 'AV'),
    rawShaper.checkShaping(faceRaw, 'AV'),
  );

  const providerRaw = createFontMetricsProvider(rawShaper, { family: 'Parity', sizePx: 20 });
  const providerWired = createFontMetricsProvider(wiredShaper, { family: 'Parity', sizePx: 20 });
  assert.equal(providerWired.getAdvance(faceWired, 65), providerRaw.getAdvance(faceRaw, 65));
  assert.equal(providerWired.getKern(faceWired, 65, 86), providerRaw.getKern(faceRaw, 65, 86));
  assert.equal(providerWired.getMetrics(faceWired).lineHeightPx, providerRaw.getMetrics(faceRaw).lineHeightPx);

  // Async factory accepts the same canonical adapter and stays behavior-identical.
  const asyncAdapter = createFontCoreAdapter({ fontExports: freshExports() });
  const asyncShaper = await createFontShaperAsync({ adapter: asyncAdapter });
  assert.ok(asyncShaper instanceof AirFontShaper);
  assert.equal(asyncShaper.adapter, asyncAdapter);
  asyncShaper.openFace(font, { family: 'Parity', fontSizePx: 20 });
  assert.equal(asyncShaper.getAdvance(65), rawShaper.getAdvance(65));

  // resolve/create pass-through and disposed-adapter fail-closed behavior.
  assert.equal(resolveFontCoreAdapter(adapter), adapter);
  assert.equal(createFontCoreAdapter(adapter), adapter);
  assert.equal(adapter.dispose(), true);
  assert.throws(
    () => resolveFontCoreAdapter(adapter),
    (err) => err instanceof FontCoreAdapterError && err.code === FONT_CORE_ERROR.DISPOSED,
  );
  assert.throws(
    () => createFontShaper({ adapter }),
    (err) => err instanceof FontShaperError && err.code === FONT_SHAPER_ERROR.WASM_INSTANTIATE_FAILED,
  );
});

test('M171/M180 shaper-wired adapter: high-water capacity staging and owner-tracked skip-copy with hash-verified recovery', () => {
  const font = buildMinimalTtf({ includeKern: true });
  const counters = { ensure: 0, parse: 0 };
  const ex = freshExports();
  const wrapped = wrapCounting(ex, counters);
  const adapter = createFontCoreAdapter({ fontExports: wrapped });
  const shaper = createFontShaper({ adapter });

  const face = shaper.openFace(font, { family: 'Cap', fontSizePx: 16 });
  assert.equal(counters.ensure, 1, 'openFace stages font bytes exactly once');
  assert.equal(counters.parse, 1, 'openFace parses once');
  const stagedCapacity = wrapped.fs_input_capacity() >>> 0;
  assert.ok(stagedCapacity >= font.byteLength, 'Font slot capacity is high-water >= requested');
  assert.equal(stagedCapacity % 64, 0, 'Font slot capacity is 64-byte aligned');
  assert.equal(shaper._shared.inputByteLength, font.byteLength);
  assert.equal(shaper._shared.inputOwner, `font:${face.id}`);

  const advA16 = shaper.getAdvance(face, 65);
  const ensureAfterOpen = counters.ensure;

  // Same-face size switch keeps the owner-tracked input bytes resident: no re-copy.
  const advA20 = shaper.getAdvance({ family: 'Cap', sizePx: 20 }, 65);
  assert.ok(advA20 > advA16, 'size 20 advance scales up');
  assert.equal(counters.ensure, ensureAfterOpen, 'same-face size switch skips the byte re-copy');
  assert.equal(counters.parse, 2, 'size change re-parses once');

  // Raw external staging growth keeps the high-water capacity >= byteLength and
  // the owner tracking intact: the next size switch skips the byte copy, the
  // parse sees the enlarged staged length and the fontHash verification
  // recovers by rewriting the exact font bytes once.
  ex.fs_input_ensure_capacity(font.byteLength + 16);
  const grownCapacity = wrapped.fs_input_capacity() >>> 0;
  assert.ok(grownCapacity >= font.byteLength + 16, 'high-water capacity grew to cover the raw request');
  assert.equal(grownCapacity % 64, 0);
  const ensureBeforeRecovery = counters.ensure;
  const parseBeforeRecovery = counters.parse;
  const advV16 = shaper.getAdvance({ family: 'Cap', sizePx: 16 }, 86);
  assert.equal(counters.ensure, ensureBeforeRecovery + 1, 'hash mismatch forces an exact-size byte rewrite');
  assert.equal(counters.parse, parseBeforeRecovery + 2, 'mismatched parse is retried once after the rewrite');
  assert.ok(wrapped.fs_input_capacity() >= font.byteLength, 'rewrite keeps the high-water capacity');
  assert.equal(wrapped.fs_input_capacity() % 64, 0);
  assert.notEqual(wrapped.fs_input_ptr(), 0);
  assert.equal(wrapped.fs_input_ptr() % 64, 0, 'Font slot base pointer is 64-byte aligned');

  // Independent oracle instance yields the same 16px advance after the rewrite.
  const oracle = createFontShaper({ wasmBytes: WASM_BYTES });
  oracle.openFace(font, { family: 'Cap', fontSizePx: 16 });
  assert.equal(advV16, oracle.getAdvance(86));

  // Batch staging through the canonical adapter overwrites input with code points
  // and flips the shared owner to 'cps'. Use code points not yet in the advance
  // cache so the fill path runs.
  const batch = shaper.getAdvances({ family: 'Cap', sizePx: 16 }, [67, 68]);
  assert.equal(batch.length, 2);
  assert.equal(shaper._shared.inputOwner, 'cps');
  assert.equal(shaper._shared.inputByteLength, 0);
  const capAfterBatch = wrapped.fs_input_capacity() >>> 0;
  assert.ok(capAfterBatch >= 8, 'high-water capacity still covers the staged code points');
  assert.equal(capAfterBatch % 64, 0);
  const inputPtr = wrapped.fs_input_ptr() >>> 0;
  assert.equal(inputPtr % 64, 0);
  assert.deepEqual(Array.from(new Uint32Array(wrapped.memory.buffer, inputPtr, 2)), [67, 68]);
  assert.equal(shaper.getAdvance({ family: 'Cap', sizePx: 16 }, 67), batch[0]);
  assert.equal(shaper.getAdvance({ family: 'Cap', sizePx: 16 }, 68), batch[1]);

  // Owner tracking forces a byte rewrite on the next face parse even though the
  // high-water capacity still covers the font length.
  const ensureBeforeOwnerRewrite = counters.ensure;
  const advV20 = shaper.getAdvance({ family: 'Cap', sizePx: 20 }, 86);
  assert.equal(counters.ensure, ensureBeforeOwnerRewrite + 1, 'cps owner mismatch forces a font byte rewrite');
  assert.equal(shaper._shared.inputOwner, `font:${face.id}`);
  assert.equal(shaper._shared.inputByteLength, font.byteLength);
  const oracle20 = createFontShaper({ wasmBytes: WASM_BYTES });
  oracle20.openFace(font, { family: 'Cap', fontSizePx: 20 });
  assert.equal(advV20, oracle20.getAdvance(86));
});

test('M171 consolidated kernel keeps capacity, pointer equality, null-pointer and growth-refresh checks', () => {
  const font = buildMinimalTtf();
  const counters = { ensure: 0, parse: 0 };

  // Canonical adapter: short capacity fails closed with typed details.
  {
    const ex = freshExports();
    const wrapped = wrapCounting(ex, counters);
    wrapped.fs_input_capacity = () => 1;
    const adapter = createFontCoreAdapter({ fontExports: wrapped });
    assert.throws(
      () => adapter.stageInput(font),
      (err) => err instanceof FontCoreAdapterError
        && err.code === FONT_CORE_ERROR.INPUT_CAPACITY_SHORT
        && err.requested === font.byteLength
        && err.capacity === 1,
    );
  }
  // Canonical adapter: null input pointer fails closed before writing.
  {
    const ex = freshExports();
    const wrapped = wrapCounting(ex, counters);
    wrapped.fs_input_ensure_capacity = () => 0;
    wrapped.fs_input_capacity = () => font.byteLength;
    const adapter = createFontCoreAdapter({ fontExports: wrapped });
    assert.throws(
      () => adapter.stageInput(font),
      (err) => err instanceof FontCoreAdapterError
        && err.code === FONT_CORE_ERROR.MEMORY_OUT_OF_BOUNDS
        && err.reason === 'null-pointer',
    );
  }
  // Authority: ensure_capacity pointer must equal fs_input_ptr().
  {
    const ex = freshExports();
    const wrapped = wrapCounting(ex, counters);
    wrapped.fs_input_ensure_capacity = (...args) => ex.fs_input_ensure_capacity(...args) + 4;
    const authority = createFontShaperAuthority(wrapped);
    assert.throws(
      () => authority.parseFace(font, { fontSizePx: 20 }),
      (err) => err.code === 'INVALID_NATIVE_RETURN'
        && err.reason === 'pointer-mismatch'
        && err.ensurePtr === err.inputPtr + 4,
    );
    assert.equal(authority.hasFace, false);
  }
  // Canonical adapter: typed arrays are re-read from the live memory.buffer after growth.
  {
    let buffer = new ArrayBuffer(64);
    const memory = { get buffer() { return buffer; } };
    const inputPtr = 16;
    const outputPtr = 8;
    let capacity = 0;
    const state = { parsed: false };
    const exportsObj = {
      memory,
      fs_input_ptr: () => inputPtr,
      fs_input_capacity: () => capacity,
      fs_input_ensure_capacity: (n) => {
        capacity = n;
        if (inputPtr + n > buffer.byteLength) buffer = new ArrayBuffer(Math.max(inputPtr + n, buffer.byteLength * 2));
        return inputPtr;
      },
      fs_parse_face: () => { state.parsed = true; return 0; },
      fs_units_per_em: () => 1000,
      fs_font_hash: () => 7,
      fs_ascender_px: () => 12.8,
      fs_descender_px: () => -3.2,
      fs_line_height_px: () => 16,
      fs_advance_of: () => 9.5,
      fs_kern_of: () => 0,
      fs_glyph_bbox: () => 1,
      fs_output_ptr: () => outputPtr,
      fs_fill_advances: (count) => {
        const dv = new DataView(buffer, outputPtr, count * 4);
        for (let i = 0; i < count; i += 1) dv.setFloat32(i * 4, 9.5, true);
        return count;
      },
      fs_check_shaping: () => 0,
    };
    const adapter = createFontCoreAdapter({ fontExports: exportsObj });
    const initialBuffer = buffer;
    const big = new Uint8Array(64);
    for (let i = 0; i < big.length; i += 1) big[i] = (i * 5 + 1) & 0xff;
    const staged = adapter.stageInput(big);
    assert.notEqual(buffer, initialBuffer, 'ensure_capacity grew the backing buffer');
    assert.deepEqual(Array.from(new Uint8Array(buffer, staged.ptr, big.length)), Array.from(big));
    adapter.parseFace(0, 16);
    const advances = adapter.fillAdvances([65, 86]);
    assert.deepEqual(Array.from(advances), [9.5, 9.5]);
  }
});

test('M171 staging implementation lives only in the canonical font-core-adapter module', () => {
  const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
  const shaperSrc = read('../../src/air-font/font-shaper.mjs');
  const authoritySrc = read('../../src/air-font/font-shaper-authority.mjs');
  const coreSrc = read('../../src/air-font/font-core-adapter.mjs');

  // font-shaper keeps exactly one direct fs_input call: the documented
  // owner-tracked high-water capacity (>= byteLength) skip-copy check.
  assert.equal((shaperSrc.match(/fs_input_ensure_capacity\s*\(/g) || []).length, 0, 'font-shaper must not call fs_input_ensure_capacity directly');
  assert.equal((shaperSrc.match(/fs_input_ptr\s*\(/g) || []).length, 0, 'font-shaper must not call fs_input_ptr directly');
  assert.equal((shaperSrc.match(/this\.exports\.fs_input_capacity\s*\(/g) || []).length, 1, 'font-shaper keeps only the skip-copy capacity check');
  assert.equal(shaperSrc.includes('new DataView(this.memory.buffer'), false, 'font-shaper must not stage code points inline');
  assert.ok(shaperSrc.includes("from './font-core-adapter.mjs'"), 'font-shaper must import the canonical adapter kernel');

  // Authority delegates every fs_* staging/output primitive to the canonical kernel.
  assert.equal(/fs_input_ensure_capacity/.test(authoritySrc), false, 'authority must not implement/call fs_input_ensure_capacity');
  assert.equal(/fs_input_ptr/.test(authoritySrc), false, 'authority must not implement/call fs_input_ptr');
  assert.equal(/fs_input_capacity/.test(authoritySrc), false, 'authority must not implement/call fs_input_capacity');
  assert.equal(/memory\.buffer/.test(authoritySrc), false, 'authority must not read memory.buffer directly');
  assert.ok(authoritySrc.includes("from './font-core-adapter.mjs'"), 'authority must import the canonical adapter kernel');

  // The canonical module really owns the shared staging kernel used by all three surfaces.
  assert.ok(coreSrc.includes('function stageInputPayload('), 'single staging kernel exists');
  assert.ok(coreSrc.includes('function createAuthorityFsAccess('), 'authority delegation kernel exists');
  assert.ok(coreSrc.includes('function createShaperFsAccess('), 'shaper delegation kernel exists');
  assert.ok(coreSrc.includes('function resolveCoreBinding('), 'core binding validation exists');
  assert.ok(coreSrc.includes('function classifyAuthorityBindingOptions('), 'authority binding validation exists');
});
