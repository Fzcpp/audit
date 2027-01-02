/**
 * M970 INLINEASCIIBYTE differential correctness tests for
 * `src/air-vnode/inline-core-adapter.mjs`.
 *
 * Pure Node tests (no browser, no cargo, no wall-clock thresholds):
 *   - 1000+ random/boundary ASCII + UTF-8 spans encoded through the current
 *     adapter and through the `audit-tower-base` baseline module
 *     (`git show audit-tower-base:src/air-vnode/inline-core-adapter.mjs`) must
 *     produce identical staged bytes, span lengths, 4-byte aligned relative
 *     offsets, `air_style_input_ensure` requests, kernel call order, return
 *     values and encode-cache counters on cold misses and warm hits (including
 *     entries at/over the 256 KiB cache-entry boundary that must skip the
 *     memo);
 *   - `decodeAsciiRun` / `decodeUtf8Range` over random ASCII, multibyte and
 *     boundary strings decode exactly like the baseline module and like the
 *     original pool strings (including runs around the 16/8/4/2 tail splits);
 *   - malformed kernel pool bytes still fail closed with baseline-identical
 *     typed MALFORMED_OUTPUT errors;
 *   - lone-surrogate inputs throw baseline-identical INVALID_UTF8 errors
 *     without reaching the kernel or touching the cache.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentModule from '../../src/air-vnode/inline-core-adapter.mjs';

const WORKTREE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASELINE_REL = 'src/air-vnode/inline-core-adapter.mjs';
const WASM_PATH = path.join(WORKTREE_ROOT, 'crates/audit-core/dist/audit_core.wasm');
const WASM_MODULE = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));

function loadBaselineModule() {
  const source = execFileSync('git', ['show', `266f9a64610cf5ccf724458e54623f6e80200669:${BASELINE_REL}`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const dir = mkdtempSync(path.join(tmpdir(), 'm970-inline-baseline-'));
  const file = path.join(dir, 'inline-core-adapter-baseline.mjs');
  writeFileSync(file, source, 'utf8');
  return { dir, url: pathToFileURL(file).href };
}

const baseline = loadBaselineModule();
const baselineModule = await import(baseline.url);
test.after(() => {
  rmSync(baseline.dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Deterministic random corpus
// ---------------------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const int = (rng, n) => Math.floor(rng() * n);
const pick = (rng, arr) => arr[int(rng, arr.length)];

const ASCII_POOL = [];
for (let c = 0; c <= 0x7f; c++) ASCII_POOL.push(String.fromCharCode(c));

const MULTI_POOL = [
  '\u0080', '\u00a0', '\u00e9', '\u00ff', '\u03b1', '\u0416', '\u07ff',
  '\u0800', '\u09f3', '\u20ac', '\u4e2d', '\u65e5', '\uac00', '\ud7ff',
  '\ue000', '\uffff', '\ufffd', '😀', '🚀', '🎨', '✨', '\u{10000}', '\u{10ffff}',
];

const BOUNDARY_STRINGS = [
  '',
  'a', 'ab', 'abc', 'abcd', 'abcde', '1234567', '12345678', '123456789',
  'abcdefghijklmno', 'abcdefghijklmnop', 'abcdefghijklmnopq',
  '\u0000', '\u0000\u0000', '\u0001\u001f\u007f', '\u007f', '\u0080', '\u00ff',
  '\u07ff', '\u0800', '\ud7ff', '\ue000', '\uffff', '\ufffd',
  '😀', '😀😀', '\u{10000}', '\u{10ffff}',
  'a\u0000b', 'a\u007fb', 'a\u0080b', 'a\u07ffb', 'a\u0800b', 'a\ud7ffb',
  'a\ue000b', 'a\uffffb', 'a😀b', '😀a\u0000b中文',
  'font-family', 'rgba(12, 34, 56, 0.75)', 'calc(100% - var(--spacing-xl, 2.5rem))',
  `${'a'.repeat(15)}中`, `${'a'.repeat(16)}中`, `${'a'.repeat(17)}中`,
  `${'x'.repeat(255)}é${'y'.repeat(15)}中`, `${'z'.repeat(4095)}🚀`,
  '0123456789abcdef'.repeat(20),
];

function randomText(rng, len, asciiOnly) {
  const chunks = [];
  for (let i = 0; i < len; i++) {
    if (asciiOnly || rng() < 0.55) chunks.push(pick(rng, ASCII_POOL));
    else chunks.push(pick(rng, MULTI_POOL));
  }
  return chunks.join('');
}

const SMALL_LENGTHS = [0, 1, 2, 3, 4, 5, 7, 8, 9, 15, 16, 17, 18, 19, 23, 24, 25, 31, 32, 33, 40, 63, 64, 65, 80];
function randomLen(rng) {
  return rng() < 0.25 ? pick(rng, SMALL_LENGTHS) : int(rng, 48);
}

const STYLE_NAMES = [
  'color', 'margin', 'marginTop', 'font-family', 'background', 'content',
  '--x', '--theme-bg', '--custom', 'border-radius', 'width',
];
const PRIORITIES = ['', 'important'];

// ---------------------------------------------------------------------------
// Recording real-core kernel (captures exact staged spans + ensure requests)
// ---------------------------------------------------------------------------

function makeRecordingKernel(createAdapter) {
  const ex = new WebAssembly.Instance(WASM_MODULE, {}).exports;
  const calls = [];
  const capture = (ptr, len) => {
    const p = ptr >>> 0;
    const l = len >>> 0;
    return {
      ptr: p,
      len: l,
      bytes: l > 0 ? Buffer.from(new Uint8Array(ex.memory.buffer, p, l)) : Buffer.alloc(0),
    };
  };
  const wrapped = {
    ...ex,
    air_style_input_ensure(bytes) {
      calls.push({ fn: 'input_ensure', bytes: bytes >>> 0 });
      return ex.air_style_input_ensure(bytes);
    },
    air_style_inline_parse_css_text(ptr, len) {
      calls.push({ fn: 'parse_css_text', spans: [capture(ptr, len)] });
      return ex.air_style_inline_parse_css_text(ptr, len) >>> 0;
    },
    air_style_inline_set_property(np, nl, vp, vl, pp, pl) {
      calls.push({
        fn: 'set_property',
        spans: [capture(np, nl), capture(vp, vl), capture(pp, pl)],
      });
      return ex.air_style_inline_set_property(np, nl, vp, vl, pp, pl) >>> 0;
    },
    air_style_inline_validate_longhand(np, nl, vp, vl) {
      calls.push({
        fn: 'validate_longhand',
        spans: [capture(np, nl), capture(vp, vl)],
      });
      return ex.air_style_inline_validate_longhand(np, nl, vp, vl) >>> 0;
    },
    air_style_inline_is_dynamic(p, l) {
      calls.push({ fn: 'is_dynamic', spans: [capture(p, l)] });
      return ex.air_style_inline_is_dynamic(p, l) >>> 0;
    },
  };
  const adapter = createAdapter({ exports: wrapped, memory: ex.memory });
  return { ex, calls, adapter };
}

function normalizeCall(call) {
  if (call.fn === 'input_ensure') return { fn: call.fn, bytes: call.bytes };
  let base = 0;
  for (const s of call.spans) {
    if (s.len > 0) {
      base = s.ptr;
      break;
    }
  }
  return {
    fn: call.fn,
    spans: call.spans.map((s) => ({
      len: s.len,
      offset: s.len > 0 ? s.ptr - base : 0,
      bytes: s.bytes,
    })),
  };
}

function invoke(adapter, kind, args) {
  if (kind === 'isDynamic') return adapter.isDynamic(args[0]);
  if (kind === 'validateLonghand') return adapter.validateLonghand(args[0], args[1]);
  if (kind === 'expandNewProperty') return adapter.expandNewProperty(args[0], args[1], args[2]);
  return adapter.parseCssText(args[0]);
}

function assertSameError(curErr, baseErr, label) {
  assert.ok(curErr && baseErr, `${label}: both implementations throw`);
  assert.equal(curErr.name, baseErr.name, `${label}: error name`);
  assert.equal(curErr.code, baseErr.code, `${label}: error code`);
  assert.equal(curErr.message, baseErr.message, `${label}: error message`);
  assert.equal(curErr.operation, baseErr.operation, `${label}: error operation`);
  assert.equal(curErr.kernelStatus, baseErr.kernelStatus, `${label}: error kernelStatus`);
}

function makeParityRunner(curState, baseState) {
  let spansChecked = 0;
  return {
    get spansChecked() {
      return spansChecked;
    },
    run(kind, args, label) {
      const curStart = curState.calls.length;
      const baseStart = baseState.calls.length;
      let curVal;
      let baseVal;
      let curErr = null;
      let baseErr = null;
      try {
        curVal = invoke(curState.adapter, kind, args);
      } catch (err) {
        curErr = err;
      }
      try {
        baseVal = invoke(baseState.adapter, kind, args);
      } catch (err) {
        baseErr = err;
      }
      if (curErr || baseErr) {
        assertSameError(curErr, baseErr, label);
      } else {
        assert.deepStrictEqual(curVal, baseVal, `${label}: return value`);
      }
      const curCalls = curState.calls.slice(curStart);
      const baseCalls = baseState.calls.slice(baseStart);
      for (const call of curCalls) {
        if (!call.spans) continue;
        for (const span of call.spans) {
          spansChecked += 1;
          if (span.len > 0) {
            assert.equal(span.ptr % 4, 0, `${label}: staged span is 4-byte aligned`);
          } else {
            assert.equal(span.ptr, 0, `${label}: empty span reports null pointer`);
          }
        }
      }
      assert.deepStrictEqual(
        curCalls.map(normalizeCall),
        baseCalls.map(normalizeCall),
        `${label}: kernel call stream (ensure requests + staged spans)`,
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('M970 encodeSpans matches audit-tower-base baseline on 1000+ random/boundary spans (misses + warm hits)', () => {
  currentModule.clearInlineCoreAdapterEncodeCache();
  baselineModule.clearInlineCoreAdapterEncodeCache();
  const curState = makeRecordingKernel(currentModule.createInlineCoreAdapter);
  const baseState = makeRecordingKernel(baselineModule.createInlineCoreAdapter);
  const parity = makeParityRunner(curState, baseState);

  const replayCases = [];
  const record = (kind, args) => {
    parity.run(kind, args, `${kind}(${JSON.stringify(args).slice(0, 96)})`);
    replayCases.push([kind, args]);
  };

  // 1) Boundary strings across all span arities.
  for (const s of BOUNDARY_STRINGS) {
    record('isDynamic', [s]);
    record('validateLonghand', ['--prop', s]);
    record('validateLonghand', [s, '1px']);
    record('expandNewProperty', ['color', s, '']);
    record('expandNewProperty', ['--custom', s, 'important']);
  }
  for (const a of BOUNDARY_STRINGS.slice(0, 12)) {
    for (const b of BOUNDARY_STRINGS.slice(0, 12)) {
      record('validateLonghand', [a, b]);
    }
  }
  for (const s of BOUNDARY_STRINGS.slice(0, 16)) {
    record('expandNewProperty', [`--x${s.length}`, s, s.length % 2 ? 'important' : '']);
  }

  // 2) Cache-entry size boundary (256 KiB): at/under the cap memoizes, over skips.
  record('isDynamic', ['a'.repeat(262143)]);
  record('isDynamic', ['a'.repeat(262144)]);
  record('isDynamic', ['a'.repeat(262145)]);
  record('isDynamic', ['😀'.repeat(65536)]);
  record('isDynamic', ['😀'.repeat(65537)]);
  record('validateLonghand', ['a'.repeat(200000), 'b'.repeat(100000)]);

  // 3) Lone surrogates fail closed identically and never reach the kernel/cache.
  const loneSurrogates = ['\ud800', '\udc00', 'ok\ud800tail', 'ok\udc00tail', '😀\ud800', '\udfff', 'a\ud800\ud800😀'];
  for (const bad of loneSurrogates) {
    record('isDynamic', [bad]);
    record('validateLonghand', ['color', bad]);
    record('validateLonghand', [bad, 'red']);
    record('expandNewProperty', ['color', bad, '']);
    record('expandNewProperty', [bad, 'red', '']);
    record('parseCssText', [bad]);
  }

  // 4) 1500 random cases over 1/2/3 spans and CSS text, ASCII/multibyte mixed.
  const rng = mulberry32(0x9705eed);
  for (let i = 0; i < 1500; i++) {
    const mode = i % 10;
    if (mode < 3) {
      const v = randomText(rng, randomLen(rng), i % 2 === 0);
      record('isDynamic', [v]);
    } else if (mode < 6) {
      const name = rng() < 0.5 ? pick(rng, STYLE_NAMES) : randomText(rng, randomLen(rng), rng() < 0.5);
      const value = randomText(rng, randomLen(rng), i % 3 === 0);
      record('validateLonghand', [name, value]);
    } else if (mode < 9) {
      const name = rng() < 0.5 ? pick(rng, STYLE_NAMES) : randomText(rng, randomLen(rng), rng() < 0.5);
      const value = randomText(rng, randomLen(rng), i % 3 === 0);
      const prio = pick(rng, PRIORITIES);
      record('expandNewProperty', [name, value, prio]);
    } else {
      const css = randomText(rng, int(rng, 64), rng() < 0.4);
      record('parseCssText', [css]);
    }
  }

  assert.ok(parity.spansChecked > 2000, `expected 1000+ spans checked, got ${parity.spansChecked}`);

  // 5) Warm replay over the recorded corpus: encode-cache hits must stage the
  // exact same bytes/windows as cold misses (and retrace parser memo paths).
  for (const [kind, args] of replayCases) {
    parity.run(kind, args, `replay ${kind}(${JSON.stringify(args).slice(0, 64)})`);
  }

  const curStats = currentModule.getInlineCoreAdapterEncodeCacheStats();
  const baseStats = baselineModule.getInlineCoreAdapterEncodeCacheStats();
  assert.deepStrictEqual(curStats, baseStats, 'encode cache counters/occupancy match baseline');
  assert.ok(curStats.hits > 0, 'warm replay hit the encode cache');
  assert.ok(curStats.stores > 0, 'cold pass populated the encode cache');
  assert.ok(curStats.evictions > 0, 'corpus exceeded the 256-entry cache and evicted');
  assert.ok(curStats.skips > 0, 'empty/oversized entries skipped the memo');
  currentModule.clearInlineCoreAdapterEncodeCache();
  baselineModule.clearInlineCoreAdapterEncodeCache();
});

// ---------------------------------------------------------------------------
// Pool mock kernel for decodeAsciiRun / decodeUtf8Range differential checks
// ---------------------------------------------------------------------------

function buildPoolMockState(entries) {
  const chunks = [];
  const metas = [];
  let total = 0;
  for (const [name, value, prio] of entries) {
    const nb = Buffer.from(name, 'utf8');
    const vb = Buffer.from(value, 'utf8');
    const pb = Buffer.from(prio, 'utf8');
    const no = total;
    chunks.push(nb);
    total += nb.length;
    const vo = total;
    chunks.push(vb);
    total += vb.length;
    const po = total;
    chunks.push(pb);
    total += pb.length;
    const flags = (prio === 'important' ? 1 : 0) | (name.startsWith('--') ? 2 : 0);
    metas.push([no, nb.length, vo, vb.length, po, pb.length, flags, 0]);
  }
  const all = Buffer.concat(chunks, total);
  const entryPtr = 1024;
  const poolPtr = (entryPtr + metas.length * 32 + 63) & ~63;
  const pages = Math.ceil((poolPtr + total + 65535) / 65536) + 1;
  return { all, metas, entryPtr, poolPtr, total, pages };
}

function makePoolMockKernel(createAdapter, state) {
  const mem = new WebAssembly.Memory({ initial: state.pages, maximum: state.pages + 2 });
  new Uint8Array(mem.buffer, state.poolPtr, state.total).set(state.all);
  const dv = new DataView(mem.buffer);
  for (let i = 0; i < state.metas.length; i++) {
    for (let k = 0; k < 8; k++) {
      dv.setUint32(state.entryPtr + i * 32 + k * 4, state.metas[i][k], true);
    }
  }
  const ex = {
    memory: mem,
    air_style_input_ensure: () => 512,
    air_style_inline_abi_version: () => 1,
    air_style_inline_parse_css_text: () => 0,
    air_style_inline_set_property: () => 0,
    air_style_inline_validate_longhand: () => 1,
    air_style_inline_is_dynamic: () => 0,
    air_style_inline_entry_count: () => state.metas.length,
    air_style_inline_entry_stride_u32: () => 8,
    air_style_inline_entry_ptr: () => state.entryPtr,
    air_style_inline_text_pool_ptr: () => state.poolPtr,
    air_style_inline_text_pool_len: () => state.total,
    air_style_inline_error_code: () => 0,
  };
  const adapter = createAdapter({ exports: ex, memory: mem });
  return { ex, adapter, mem };
}

test('M970 decodeAsciiRun/decodeUtf8Range decode random ASCII/UTF-8/boundary pools identically to baseline', () => {
  currentModule.clearInlineCoreAdapterEncodeCache();
  baselineModule.clearInlineCoreAdapterEncodeCache();
  const entries = [];
  const rng = mulberry32(0xdec0de);
  let idx = 0;

  const addEntry = (value, custom = true, important = false) => {
    const name = custom ? `--n${idx}` : `color${idx}`;
    entries.push([name, value, important ? 'important' : '']);
    idx += 1;
  };

  for (const s of BOUNDARY_STRINGS) {
    if (s.length === 0) continue;
    addEntry(s, idx % 3 !== 0, idx % 2 === 0);
  }
  for (const n of [1, 2, 3, 4, 7, 8, 9, 15, 16, 17, 18, 31, 32, 33, 63, 64, 65, 127, 128, 129, 255, 256, 257, 1023, 4095]) {
    addEntry('a'.repeat(n), true, n % 2 === 0);
    addEntry('a'.repeat(n) + 'é中😀', false, false);
  }
  for (let i = 0; i < 500; i++) {
    const len = rng() < 0.2 ? pick(rng, SMALL_LENGTHS) : int(rng, 64);
    const value = randomText(rng, len, i % 2 === 0) || 'x';
    addEntry(value, i % 3 !== 0, rng() < 0.25);
  }
  const expected = entries.map(([n, v, p]) => [n, v, p]);

  const state = buildPoolMockState(entries);
  const cur = makePoolMockKernel(currentModule.createInlineCoreAdapter, state);
  const base = makePoolMockKernel(baselineModule.createInlineCoreAdapter, state);

  for (let i = 0; i < 24; i++) {
    const css = `--probe-${i}: ${i * 37};`;
    const curGot = cur.adapter.parseCssText(css);
    const baseGot = base.adapter.parseCssText(css);
    assert.deepStrictEqual(curGot, expected, `decode parity vs source strings (pass ${i})`);
    assert.deepStrictEqual(curGot, baseGot, `decode parity vs baseline module (pass ${i})`);
  }
  currentModule.clearInlineCoreAdapterEncodeCache();
  baselineModule.clearInlineCoreAdapterEncodeCache();
});

test('M970 malformed kernel pool bytes fail closed with baseline-identical MALFORMED_OUTPUT errors', () => {
  const badSeqs = [
    [0xff],
    [0x80],
    [0xc3],
    [0xe4, 0xb8],
    [0xf0, 0x9f, 0x98],
    [0xc0, 0x80],
    [0xed, 0xa0, 0x80],
    [0xc3, 0x28],
    [0xf4, 0x90, 0x80, 0x80],
  ];
  for (const seq of badSeqs) {
    const entries = [['--bad', 'placeholder', '']];
    const state = buildPoolMockState(entries);
    const cur = makePoolMockKernel(currentModule.createInlineCoreAdapter, state);
    const base = makePoolMockKernel(baselineModule.createInlineCoreAdapter, state);
    // Overwrite the pool value bytes with a malformed UTF-8 sequence.
    const valueOff = state.metas[0][2];
    const valueLen = state.metas[0][3];
    assert.ok(seq.length <= valueLen, 'malformed sequence fits value slot');
    new Uint8Array(cur.mem.buffer, state.poolPtr + valueOff, seq.length).set(seq);
    new Uint8Array(base.mem.buffer, state.poolPtr + valueOff, seq.length).set(seq);
    new DataView(cur.mem.buffer).setUint32(state.entryPtr + 12, seq.length, true);
    new DataView(base.mem.buffer).setUint32(state.entryPtr + 12, seq.length, true);

    let curErr = null;
    let baseErr = null;
    try {
      cur.adapter.parseCssText(`color: ${Math.random()}; --m: ${seq.length};`);
    } catch (err) {
      curErr = err;
    }
    try {
      base.adapter.parseCssText(`color: ${Math.random()}; --m: ${seq.length};`);
    } catch (err) {
      baseErr = err;
    }
    assertSameError(curErr, baseErr, `malformed seq ${seq.join(',')}`);
    assert.equal(curErr.code, currentModule.INLINE_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT);
  }
  currentModule.clearInlineCoreAdapterEncodeCache();
  baselineModule.clearInlineCoreAdapterEncodeCache();
});
