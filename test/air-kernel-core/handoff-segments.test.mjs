// M254/M606: JS core ABI v5 handoff registry helpers (src/air-kernel-core/handoff-segments.mjs).
//
// Contract (crates/audit-core/ABI.md §11): `createCoreHandoffBinding` /
// `loadCoreHandoff` validate a core ABI 5 binding fail-closed (abi 5, valid
// 0x7ffffffe capability mask with CAP_ARENA_HANDOFF 0x1000, all seven
// air_arena_* exports, handoff ABI 1, shared memory) and expose the segment
// desc/ptr/validate/release/epoch helpers plus the 32-byte SegmentDesc codec
// and the style/layout/render status -> SegmentError mappers. ABI 1-4 are
// retired and rejected fail-closed.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CORE_HANDOFF_ABI_VERSION,
  CORE_HANDOFF_ALL_EXPORTS,
  CORE_HANDOFF_CAPABILITY,
  CORE_HANDOFF_DESC_BYTES,
  CORE_HANDOFF_DESC_WORDS,
  CORE_HANDOFF_ERROR,
  CORE_HANDOFF_KNOWN_CAPABILITIES,
  CORE_HANDOFF_NAMESPACE_EXPORTS,
  CORE_HANDOFF_REQUIRED_EXPORTS,
  CORE_HANDOFF_V3_SURFACE,
  CoreHandoffError,
  LAYOUT_HANDOFF_ERROR_BASE,
  LAYOUT_HANDOFF_SESSION_NOT_READY,
  RENDER_HANDOFF_PROTOCOL_ERRORS,
  SEGMENT_ERROR,
  SEGMENT_ERROR_NAME,
  SEGMENT_KIND,
  SEGMENT_KIND_INFO,
  SEGMENT_KIND_NAME,
  SEGMENT_SLOT,
  SEGMENT_SLOT_NAME,
  STYLE_HANDOFF_ERROR_BASE,
  STYLE_HANDOFF_OUTPUT_NOT_RESOLVED,
  createCoreHandoffBinding,
  decodeSegmentDesc,
  loadCoreHandoff,
  loadCoreHandoffAsync,
  layoutStatusToSegmentError,
  normalizeSegmentKind,
  renderProtocolErrorToSegmentError,
  styleStatusToSegmentError,
} from '../../src/air-kernel-core/handoff-segments.mjs';
import {
  CORE_ARENA_EXPORTS,
  CORE_LAYOUT_EXPORTS_V5,
  CORE_LOADER_ERROR,
  CORE_RENDER_EXPORTS_V5,
  CORE_STYLE_EXPORTS_V5,
  loadCoreWasm,
} from '../../src/air-kernel-core/core-loader.mjs';

const V5_WASM = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);

function readBytes(url) {
  const buf = readFileSync(url);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

function expectHandoffError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CoreHandoffError, `expected CoreHandoffError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

function descWords(overrides = {}) {
  const base = {
    id: 7,
    kind: 1,
    slot: 1,
    ownerHandle: 3,
    ownerGeneration: 2,
    ptr: 1024,
    len: 512,
    align: 4,
    ...overrides,
  };
  return [base.id, base.kind, base.slot, base.ownerHandle, base.ownerGeneration, base.ptr, base.len, base.align];
}

const V5_EXPORT_NAMES = WebAssembly.Module.exports(new WebAssembly.Module(readFileSync(V5_WASM)))
  .map((entry) => entry.name);

test('M254 handoff-segments constants mirror ABI §11.5/§11.6 kinds, slots, errors and status bands', () => {
  assert.equal(CORE_HANDOFF_ABI_VERSION, 1);
  assert.equal(CORE_HANDOFF_DESC_WORDS, 8);
  assert.equal(CORE_HANDOFF_DESC_BYTES, 32);
  assert.equal(CORE_HANDOFF_CAPABILITY, 0x1000);
  assert.equal(CORE_HANDOFF_KNOWN_CAPABILITIES, 0x7ffffffe);
  assert.equal(CORE_HANDOFF_REQUIRED_EXPORTS.length, 7);
  assert.ok(CORE_HANDOFF_REQUIRED_EXPORTS.includes('air_arena_segment_desc'));
  assert.ok(CORE_HANDOFF_REQUIRED_EXPORTS.includes('air_arena_segment_epoch'));
  assert.equal(CORE_HANDOFF_ALL_EXPORTS.length, 16);
  assert.equal(new Set(CORE_HANDOFF_ALL_EXPORTS).size, 16);
  assert.equal(CORE_HANDOFF_NAMESPACE_EXPORTS.style.length, 2);
  assert.equal(CORE_HANDOFF_NAMESPACE_EXPORTS.layout.length, 4);
  assert.equal(CORE_HANDOFF_NAMESPACE_EXPORTS.render.length, 3);

  // The re-exported ABI 5 surfaces are the exact core-loader dist-v5 tables and
  // every name is exported by the committed dist-v5 wasm (ABI §13.2: layout 54
  // incl. math-expr-v1, style 101 incl. VALABI, render 101, arena 7).
  assert.equal(CORE_HANDOFF_V3_SURFACE.layout, CORE_LAYOUT_EXPORTS_V5);
  assert.equal(CORE_HANDOFF_V3_SURFACE.style, CORE_STYLE_EXPORTS_V5);
  assert.equal(CORE_HANDOFF_V3_SURFACE.render, CORE_RENDER_EXPORTS_V5);
  assert.equal(CORE_HANDOFF_V3_SURFACE.arena, CORE_ARENA_EXPORTS);
  const wasmExports = new Set(V5_EXPORT_NAMES);
  for (const [namespace, count] of Object.entries({ layout: 54, style: 101, render: 101, arena: 7 })) {
    const names = CORE_HANDOFF_V3_SURFACE[namespace];
    assert.equal(names.length, count, `${namespace} surface length`);
    assert.equal(new Set(names).size, count, `${namespace} surface entries unique`);
    const inWasm = V5_EXPORT_NAMES.filter((name) => name.startsWith(`air_${namespace}_`)).sort();
    assert.deepEqual([...names].sort(), inWasm, `${namespace} surface equals the dist-v5 exports`);
  }
  for (const [namespace, names] of Object.entries(CORE_HANDOFF_NAMESPACE_EXPORTS)) {
    for (const name of names) {
      assert.ok(CORE_HANDOFF_V3_SURFACE[namespace].includes(name), `${namespace} surface exposes ${name}`);
    }
  }
  for (const name of CORE_HANDOFF_ALL_EXPORTS) {
    assert.ok(wasmExports.has(name), `dist-v5 exports handoff function ${name}`);
  }

  assert.deepEqual({ ...SEGMENT_KIND }, {
    STYLE_ROWS: 1,
    STYLE_UST1: 2,
    LAYOUT_ROWS: 3,
    LAYOUT_LINES: 4,
    LAYOUT_GLYPHS: 5,
    LAYOUT_TEXT_OUT: 6,
    FONT_ADVANCES: 7,
    LAYOUT_STICKY: 8,
    LAYOUT_PSEUDO: 9,
    LAYOUT_CLIP_WORDS: 10,
    LAYOUT_TREE_LINKS: 11,
    LAYOUT_CHILDREN: 12,
  });
  assert.deepEqual({ ...SEGMENT_KIND_NAME }, {
    1: 'STYLE_ROWS',
    2: 'STYLE_UST1',
    3: 'LAYOUT_ROWS',
    4: 'LAYOUT_LINES',
    5: 'LAYOUT_GLYPHS',
    6: 'LAYOUT_TEXT_OUT',
    7: 'FONT_ADVANCES',
    8: 'LAYOUT_STICKY',
    9: 'LAYOUT_PSEUDO',
    10: 'LAYOUT_CLIP_WORDS',
    11: 'LAYOUT_TREE_LINKS',
    12: 'LAYOUT_CHILDREN',
  });
  assert.deepEqual({ ...SEGMENT_KIND_INFO }, {
    1: { kind: 1, name: 'STYLE_ROWS', producer: 'style', rowBytes: 512, align: 4 },
    2: { kind: 2, name: 'STYLE_UST1', producer: 'style', rowBytes: 0, align: 4 },
    3: { kind: 3, name: 'LAYOUT_ROWS', producer: 'layout', rowBytes: 136, align: 8 },
    4: { kind: 4, name: 'LAYOUT_LINES', producer: 'layout', rowBytes: 40, align: 4 },
    5: { kind: 5, name: 'LAYOUT_GLYPHS', producer: 'layout', rowBytes: 64, align: 8 },
    6: { kind: 6, name: 'LAYOUT_TEXT_OUT', producer: 'layout', rowBytes: 0, align: 1 },
    7: { kind: 7, name: 'FONT_ADVANCES', producer: 'font', rowBytes: 4, align: 4 },
    8: { kind: 8, name: 'LAYOUT_STICKY', producer: 'layout', rowBytes: 64, align: 4 },
    9: { kind: 9, name: 'LAYOUT_PSEUDO', producer: 'layout', rowBytes: 12, align: 4 },
    10: { kind: 10, name: 'LAYOUT_CLIP_WORDS', producer: 'layout', rowBytes: 4, align: 4 },
    11: { kind: 11, name: 'LAYOUT_TREE_LINKS', producer: 'layout', rowBytes: 48, align: 4 },
    12: { kind: 12, name: 'LAYOUT_CHILDREN', producer: 'layout', rowBytes: 4, align: 4 },
  });
  for (let kind = 1; kind <= 12; kind += 1) {
    const name = SEGMENT_KIND_NAME[kind];
    assert.equal(SEGMENT_KIND[name], kind, `SEGMENT_KIND.${name}`);
    assert.equal(SEGMENT_KIND_INFO[kind].kind, kind, `SEGMENT_KIND_INFO[${kind}].kind`);
    assert.equal(SEGMENT_KIND_INFO[kind].name, name, `SEGMENT_KIND_INFO[${kind}].name`);
    assert.ok(SEGMENT_KIND_INFO[kind].align >= 1 && SEGMENT_KIND_INFO[kind].align <= 64);
    assert.equal(normalizeSegmentKind(name), kind, `normalizeSegmentKind(${name})`);
    assert.equal(normalizeSegmentKind(kind), kind, `normalizeSegmentKind(${kind})`);
  }
  assert.deepEqual({ ...SEGMENT_SLOT }, { FONT: 0, STYLE: 1, LAYOUT: 2, RENDER: 3 });
  assert.deepEqual({ ...SEGMENT_SLOT_NAME }, { 0: 'FONT', 1: 'STYLE', 2: 'LAYOUT', 3: 'RENDER' });
  for (const [name, slot] of Object.entries(SEGMENT_SLOT)) {
    assert.equal(SEGMENT_SLOT_NAME[slot], name, `SEGMENT_SLOT_NAME[${slot}]`);
  }
  assert.deepEqual({ ...SEGMENT_ERROR }, {
    OK: 0,
    INVALID_ID: 1,
    KIND_MISMATCH: 2,
    LEN_MISMATCH: 3,
    MISALIGNED: 4,
    STALE_GENERATION: 5,
    STALE_EPOCH: 6,
    TABLE_FULL_OR_OOM: 7,
    INVALID_OWNER: 8,
    INVALID_ARGUMENT: 9,
    UNSUPPORTED: 10,
  });
  assert.deepEqual({ ...SEGMENT_ERROR_NAME }, {
    0: 'OK',
    1: 'INVALID_ID',
    2: 'KIND_MISMATCH',
    3: 'LEN_MISMATCH',
    4: 'MISALIGNED',
    5: 'STALE_GENERATION',
    6: 'STALE_EPOCH',
    7: 'TABLE_FULL_OR_OOM',
    8: 'INVALID_OWNER',
    9: 'INVALID_ARGUMENT',
    10: 'UNSUPPORTED',
  });
  for (const [name, code] of Object.entries(SEGMENT_ERROR)) {
    assert.equal(SEGMENT_ERROR_NAME[code], name, `SEGMENT_ERROR_NAME[${code}]`);
  }
  assert.equal(STYLE_HANDOFF_ERROR_BASE, 31);
  assert.equal(STYLE_HANDOFF_OUTPUT_NOT_RESOLVED, 22);
  assert.equal(LAYOUT_HANDOFF_ERROR_BASE, 44);
  assert.equal(LAYOUT_HANDOFF_SESSION_NOT_READY, 33);
  for (let code = 0; code <= 10; code += 1) {
    const name = SEGMENT_ERROR_NAME[code];
    assert.deepEqual({ ...styleStatusToSegmentError(STYLE_HANDOFF_ERROR_BASE + code) }, { code, name });
    assert.deepEqual({ ...layoutStatusToSegmentError(LAYOUT_HANDOFF_ERROR_BASE + code) }, { code, name });
  }
  assert.equal(Object.keys(RENDER_HANDOFF_PROTOCOL_ERRORS).length, 9);
  assert.deepEqual({ ...RENDER_HANDOFF_PROTOCOL_ERRORS }, {
    'handoff-invalid-id': SEGMENT_ERROR.INVALID_ID,
    'handoff-kind': SEGMENT_ERROR.KIND_MISMATCH,
    'handoff-len': SEGMENT_ERROR.LEN_MISMATCH,
    'handoff-misaligned': SEGMENT_ERROR.MISALIGNED,
    'handoff-stale': SEGMENT_ERROR.STALE_GENERATION,
    'handoff-capacity': SEGMENT_ERROR.TABLE_FULL_OR_OOM,
    'handoff-owner': SEGMENT_ERROR.INVALID_OWNER,
    'handoff-argument': SEGMENT_ERROR.INVALID_ARGUMENT,
    'handoff-unsupported': SEGMENT_ERROR.UNSUPPORTED,
  });
  assert.equal(normalizeSegmentKind('STYLE_ROWS'), 1);
  assert.equal(normalizeSegmentKind('layout_tree_links'), 11);
  assert.equal(normalizeSegmentKind(12), 12);
  assert.equal(normalizeSegmentKind('nope'), null);
});

test('M254 decodeSegmentDesc decodes the 32-byte LE layout and rejects invariant violations', () => {
  const desc = decodeSegmentDesc(descWords());
  assert.deepEqual({ ...desc }, {
    id: 7,
    kind: 1,
    kindName: 'STYLE_ROWS',
    slot: 1,
    slotName: 'STYLE',
    ownerHandle: 3,
    ownerGeneration: 2,
    ptr: 1024,
    len: 512,
    align: 4,
  });
  assert.ok(Object.isFrozen(desc));
  const empty = decodeSegmentDesc(descWords({ ptr: 0, len: 0, align: 1 }));
  assert.equal(empty.len, 0);
  assert.equal(empty.ptr, 0);

  expectHandoffError(() => decodeSegmentDesc([1, 1, 1]), CORE_HANDOFF_ERROR.DESC_INVALID, (e) => e.details.reason === 'length');
  expectHandoffError(() => decodeSegmentDesc(descWords({ id: 0 })), CORE_HANDOFF_ERROR.DESC_INVALID, (e) => e.details.reason === 'id');
  expectHandoffError(() => decodeSegmentDesc(descWords({ kind: 99 })), CORE_HANDOFF_ERROR.DESC_INVALID, (e) => e.details.reason === 'kind');
  expectHandoffError(() => decodeSegmentDesc(descWords({ slot: 7 })), CORE_HANDOFF_ERROR.DESC_INVALID, (e) => e.details.reason === 'slot');
  expectHandoffError(() => decodeSegmentDesc(descWords({ align: 3 })), CORE_HANDOFF_ERROR.DESC_INVALID, (e) => e.details.reason === 'align');
  expectHandoffError(() => decodeSegmentDesc(descWords({ ptr: 0 })), CORE_HANDOFF_ERROR.DESC_INVALID, (e) => e.details.reason === 'ptr-zero-for-nonempty');
  expectHandoffError(() => decodeSegmentDesc(descWords({ ptr: 1026 })), CORE_HANDOFF_ERROR.DESC_INVALID, (e) => e.details.reason === 'ptr-misaligned');
  // Empty descriptor with a non-null pointer is invalid per ABI §11.6.
  expectHandoffError(
    () => decodeSegmentDesc(descWords({ ptr: 64, len: 0 })),
    CORE_HANDOFF_ERROR.DESC_INVALID,
    (e) => e.details.reason === 'ptr-nonzero-for-empty',
  );
});

test('M254 status mappers cover the style 31..41 and layout 44..54 bands and render handoff-* strings', () => {
  assert.equal(styleStatusToSegmentError(30), null);
  assert.equal(styleStatusToSegmentError(42), null);
  assert.equal(styleStatusToSegmentError(31).code, 0);
  assert.equal(styleStatusToSegmentError(31).name, 'OK');
  assert.equal(styleStatusToSegmentError(32).code, 1);
  assert.equal(styleStatusToSegmentError(32).name, 'INVALID_ID');
  assert.equal(styleStatusToSegmentError(41).code, 10);
  assert.equal(styleStatusToSegmentError(41).name, 'UNSUPPORTED');
  assert.equal(styleStatusToSegmentError(1.5), null);

  assert.equal(layoutStatusToSegmentError(43), null);
  assert.equal(layoutStatusToSegmentError(55), null);
  assert.equal(layoutStatusToSegmentError(44).code, 0);
  assert.equal(layoutStatusToSegmentError(45).name, 'INVALID_ID');
  assert.equal(layoutStatusToSegmentError(46).name, 'KIND_MISMATCH');
  assert.equal(layoutStatusToSegmentError(47).name, 'LEN_MISMATCH');
  assert.equal(layoutStatusToSegmentError(48).name, 'MISALIGNED');
  assert.equal(layoutStatusToSegmentError(49).name, 'STALE_GENERATION');
  assert.equal(layoutStatusToSegmentError(50).name, 'STALE_EPOCH');
  assert.equal(layoutStatusToSegmentError(54).name, 'UNSUPPORTED');

  const expectedProtocol = {
    'handoff-invalid-id': 'INVALID_ID',
    'handoff-kind': 'KIND_MISMATCH',
    'handoff-len': 'LEN_MISMATCH',
    'handoff-misaligned': 'MISALIGNED',
    'handoff-stale': 'STALE_GENERATION',
    'handoff-capacity': 'TABLE_FULL_OR_OOM',
    'handoff-owner': 'INVALID_OWNER',
    'handoff-argument': 'INVALID_ARGUMENT',
    'handoff-unsupported': 'UNSUPPORTED',
  };
  for (const [text, name] of Object.entries(expectedProtocol)) {
    const mapped = renderProtocolErrorToSegmentError(text);
    assert.equal(mapped.name, name, text);
    assert.equal(mapped.code, SEGMENT_ERROR[name], text);
  }
  assert.equal(renderProtocolErrorToSegmentError('ust1-canonical-stream'), null);
  assert.equal(renderProtocolErrorToSegmentError(''), null);
});

test('M254/M606 loadCoreHandoff binds committed dist-v5 (ABI 5) and exposes the live air_arena_* registry helpers', () => {
  const bytes = readBytes(V5_WASM);
  const binding = loadCoreHandoff({ wasmBytes: bytes });
  assert.equal(binding.abiVersion, 5);
  assert.equal(binding.capabilities, 0x7ffffffe);
  assert.equal(binding.handoffAbiVersion, 1);
  assert.equal(typeof binding.exports.air_arena_segment_desc, 'function');
  assert.equal(binding.memory, binding.exports.memory);

  // Fresh thread registry: empty, epoch 0, invalid ids report INVALID_ID.
  assert.equal(binding.segmentCount(), 0);
  assert.equal(binding.epoch(), 0);
  assert.equal(binding.ptr(1), 0);
  assert.equal(binding.validate(1, SEGMENT_KIND.STYLE_ROWS, 0, 4), SEGMENT_ERROR.INVALID_ID);
  assert.equal(binding.validate(1, 'style_rows', 0, 4), SEGMENT_ERROR.INVALID_ID);
  assert.equal(binding.release(1), SEGMENT_ERROR.INVALID_ID);

  // desc requires an explicit linear-memory scratch (ABI §11.5); no fallback guess.
  expectHandoffError(() => binding.desc(1), CORE_HANDOFF_ERROR.SCRATCH_REQUIRED);
  const scratch = binding.exports.air_layout_input_ensure_capacity(CORE_HANDOFF_DESC_WORDS);
  assert.ok(scratch > 0 && scratch % 4 === 0);
  const miss = binding.tryDesc(1, scratch);
  assert.deepEqual({ ...miss }, {
    ok: false,
    status: 1,
    code: 1,
    name: 'INVALID_ID',
    segmentError: 1,
    segmentErrorName: 'INVALID_ID',
  });
  expectHandoffError(
    () => binding.desc(1, scratch),
    CORE_HANDOFF_ERROR.SEGMENT_ERROR,
    (e) => e.segmentError === 1 && e.segmentErrorName === 'INVALID_ID' && e.status === 1,
  );

  // Per-call / per-binding scratch resolution (function and { ensure } shapes).
  const viaFixed = createCoreHandoffBinding({ exports: binding.exports, memory: binding.memory }, { descScratchPtr: scratch });
  assert.equal(viaFixed.tryDesc(1).code, 1);
  const viaFn = createCoreHandoffBinding(
    { exports: binding.exports, memory: binding.memory },
    { descScratch: (words) => binding.exports.air_render_input_ensure_capacity(words) },
  );
  assert.equal(viaFn.tryDesc(1).code, 1);
  const viaEnsure = createCoreHandoffBinding(
    { exports: binding.exports, memory: binding.memory },
    { descScratch: { ensure: (words) => binding.exports.air_render_input_ensure_capacity(words) } },
  );
  assert.equal(viaEnsure.tryDesc(1).code, 1);
  expectHandoffError(() => viaFixed.desc(1, 0), CORE_HANDOFF_ERROR.SCRATCH_INVALID);
  expectHandoffError(() => viaFixed.desc(1, 3), CORE_HANDOFF_ERROR.SCRATCH_INVALID, (e) => e.details.reason === 'misaligned');
  expectHandoffError(
    () => viaFixed.desc(1, binding.memory.buffer.byteLength),
    CORE_HANDOFF_ERROR.SCRATCH_INVALID,
    (e) => e.details.reason === 'out-of-bounds',
  );
  expectHandoffError(() => viaFixed.ptr(-1), CORE_HANDOFF_ERROR.ARGUMENT_INVALID);
  expectHandoffError(() => viaFixed.ptr('x'), CORE_HANDOFF_ERROR.ARGUMENT_INVALID);
  expectHandoffError(() => viaFixed.validate(1, 'bogus', 0, 4), CORE_HANDOFF_ERROR.ARGUMENT_INVALID);
  expectHandoffError(() => viaFixed.validate(1, 1, -1, 4), CORE_HANDOFF_ERROR.ARGUMENT_INVALID);
  // bytes() of an invalid id surfaces the desc error.
  expectHandoffError(() => viaFixed.bytes(1), CORE_HANDOFF_ERROR.SEGMENT_ERROR, (e) => e.segmentError === 1);
});

test('M254/M606 loadCoreHandoff fails closed on retired ABI profiles, bad abi options, bad masks and missing/invalid arena surface', () => {
  const v5Bytes = readBytes(V5_WASM);
  // Only the ABI 5 profile is loadable; legacy abi options fail closed at the loader.
  for (const abi of [1, 2, 3, 4]) {
    assert.throws(
      () => loadCoreWasm({ wasmBytes: v5Bytes, abi }),
      (err) => err && err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
      `legacy core ABI profile ${abi} rejected by core-loader`,
    );
    expectHandoffError(
      () => loadCoreHandoff({ wasmBytes: v5Bytes, abi }),
      CORE_HANDOFF_ERROR.ABI_VERSION_UNSUPPORTED,
      (err) => err.details.actual === abi,
    );
  }
  const core = loadCoreWasm({ wasmBytes: v5Bytes, abi: 5 });
  assert.equal(core.exports.air_core_abi_version(), 5);
  expectHandoffError(
    () => loadCoreHandoff({ wasmBytes: v5Bytes, abi: 2 }),
    CORE_HANDOFF_ERROR.ABI_VERSION_UNSUPPORTED,
  );
  expectHandoffError(
    () => createCoreHandoffBinding(core, { abi: 2 }),
    CORE_HANDOFF_ERROR.ABI_VERSION_UNSUPPORTED,
  );
  expectHandoffError(
    () => createCoreHandoffBinding(core, { descScratchPtr: 64, descScratch: () => 64 }),
    CORE_HANDOFF_ERROR.INVALID_OPTIONS,
  );

  // Stripped exports / synthetic ABI probes on a copy of the live ABI 5 core.
  const withExports = (overrides) => {
    const exportsObj = { ...core.exports, ...overrides };
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete exportsObj[key];
    }
    return { exports: exportsObj, memory: core.memory };
  };

  // Retired ABI 1-4 and unknown ABI 6 fail closed at the version probe.
  for (const abi of [1, 2, 3, 4, 6]) {
    expectHandoffError(
      () => createCoreHandoffBinding(withExports({ air_core_abi_version: () => abi })),
      CORE_HANDOFF_ERROR.ABI_VERSION_UNSUPPORTED,
      (err) => err.details.actual === abi,
    );
  }
  const abi5 = createCoreHandoffBinding(withExports({ air_core_abi_version: () => 5, air_core_capabilities: () => 0x7ffffffe }));
  assert.equal(abi5.abiVersion, 5);
  assert.equal(abi5.capabilities, 0x7ffffffe);

  // Capability bit 12 mandatory; reserved/unknown bits rejected against 0x7ffffffe.
  expectHandoffError(
    () => createCoreHandoffBinding(withExports({ air_core_capabilities: () => 0x7fffeffe })),
    CORE_HANDOFF_ERROR.CAPABILITY_MISSING,
    (err) => err.details.requiredBit === 0x1000,
  );
  expectHandoffError(
    () => createCoreHandoffBinding(withExports({ air_core_capabilities: () => 0x7fffffff })),
    CORE_HANDOFF_ERROR.CAPABILITIES_INVALID,
    (err) => err.details.reason === 'reserved-bit-set',
  );
  expectHandoffError(
    () => createCoreHandoffBinding(withExports({ air_core_capabilities: () => 0xfffffffe })),
    CORE_HANDOFF_ERROR.CAPABILITIES_INVALID,
    (err) => err.details.reason === 'unknown-bits',
  );
  expectHandoffError(
    () => createCoreHandoffBinding(withExports({ air_core_capabilities: () => 'x' })),
    CORE_HANDOFF_ERROR.CAPABILITIES_INVALID,
    (err) => err.details.reason === 'not-u32',
  );
  expectHandoffError(
    () => createCoreHandoffBinding(withExports({ air_core_abi_version: () => { throw new Error('boom'); } })),
    CORE_HANDOFF_ERROR.ABI_PROBE_FAILED,
  );
  expectHandoffError(
    () => createCoreHandoffBinding(withExports({ air_core_capabilities: () => { throw new Error('boom'); } })),
    CORE_HANDOFF_ERROR.ABI_PROBE_FAILED,
  );
  expectHandoffError(
    () => createCoreHandoffBinding(withExports({ air_arena_segment_desc: undefined })),
    CORE_HANDOFF_ERROR.MISSING_EXPORT,
    (err) => err.details.missing.includes('air_arena_segment_desc'),
  );
  expectHandoffError(
    () => createCoreHandoffBinding(withExports({ air_arena_handoff_abi_version: () => 2 })),
    CORE_HANDOFF_ERROR.HANDOFF_ABI_MISMATCH,
    (err) => err.details.actual === 2,
  );
  expectHandoffError(
    () => createCoreHandoffBinding(withExports({ air_arena_handoff_abi_version: () => { throw new Error('boom'); } })),
    CORE_HANDOFF_ERROR.HANDOFF_ABI_PROBE_FAILED,
  );
  expectHandoffError(
    () => createCoreHandoffBinding({ exports: { ...core.exports, memory: undefined } }),
    CORE_HANDOFF_ERROR.MEMORY_INVALID,
  );
  expectHandoffError(
    () => createCoreHandoffBinding({ exports: core.exports, memory: new WebAssembly.Memory({ initial: 1 }) }),
    CORE_HANDOFF_ERROR.MEMORY_INVALID,
    (err) => err.details.reason === 'memory-mismatch',
  );
  expectHandoffError(() => createCoreHandoffBinding(null), CORE_HANDOFF_ERROR.INVALID_CORE);
  expectHandoffError(() => loadCoreHandoff({}), CORE_HANDOFF_ERROR.INVALID_OPTIONS);
});

test('M254/M606 loadCoreHandoffAsync loads dist-v5 and rejects retired non-ABI5 profiles; source stays a pure ESM leaf', async () => {
  const v5Bytes = readBytes(V5_WASM);
  const binding = await loadCoreHandoffAsync({ wasmBytes: v5Bytes });
  assert.equal(binding.abiVersion, 5);
  assert.equal(binding.handoffAbiVersion, 1);
  assert.equal(binding.capabilities, 0x7ffffffe);
  await assert.rejects(
    () => loadCoreHandoffAsync({ wasmBytes: v5Bytes, abi: 2 }),
    (err) => err && err.code === CORE_HANDOFF_ERROR.ABI_VERSION_UNSUPPORTED,
  );
  const asyncBinding = await loadCoreHandoffAsync({
    loadBytes: async () => v5Bytes,
  });
  assert.equal(asyncBinding.capabilities, 0x7ffffffe);
  assert.equal(asyncBinding.abiVersion, 5);

  const src = readFileSync(new URL('../../src/air-kernel-core/handoff-segments.mjs', import.meta.url), 'utf8');
  assert.ok(!/\r/.test(src), 'LF endings only');
  assert.ok(!/from ['\"]node:/.test(src), 'no node: imports');
  assert.ok(!/\brequire\s*\(/.test(src), 'no require');
  assert.ok(!/\beval\s*\(|new Function\b/.test(src), 'no dynamic code generation');
});
