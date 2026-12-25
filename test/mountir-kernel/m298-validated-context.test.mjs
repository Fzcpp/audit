// M298: the mountir AIR1 adapter must validate each byte range at most once
// per (buffer, byteOffset, byteLength) — reusing one M272 validatedContext
// across decode/normalize chains on identical bytes — while clones, other
// buffers, and other ranges always validate fresh. Outputs (canonical sha)
// and error contracts must stay identical to the pre-M298 fresh-open path
// (goldens shared with M268, captured pre-M268 on wt-268 base 96aa6c0).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

import { normalizeAir1Bundle, decodeAir1WithM27 } from '../../prototypes/mountir/air1-loader-adapter.mjs';
import { buildTemplatePackage, openTemplateDescriptors } from '../../src/ir-loader/index.mjs';
import { openContainer } from '../../src/ir/container.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));

function canon(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Map) return { __map: [...value.entries()].map(([k, v]) => [k, canon(v, seen)]) };
  if (value instanceof Set) return { __set: [...value].sort() };
  if (Array.isArray(value)) return value.map((x) => canon(x, seen));
  if (seen.has(value)) return '__cycle__';
  seen.add(value);
  const out = {};
  for (const k of Object.keys(value).sort()) out[k] = canon(value[k], seen);
  seen.delete(value);
  return out;
}

function sha(value) {
  return createHash('sha256').update(JSON.stringify(canon(value))).digest('hex');
}

function loadClashAir1() {
  const p = resolve(TEST_DIR, '..', '..', 'reports', 'compiled-ir', 'bin', 'clash-royale.air1');
  const buf = readFileSync(p);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function counter() {
  return { decodeCounts: {}, normalizeCounts: {} };
}

function syntheticPackage() {
  return buildTemplatePackage({
    schemaHash: 0x01020304,
    engineHash: 0x05060708,
    fontProfileHash: 0x11223344,
    strings: ['s0', 'src/main.ts:1:1', 'v1', 'div'],
    templates: [{
      templateKey: 'card:hand',
      templateSourceId: 'src/main.ts:428:10',
      variantKey: 'hand',
      nodeCount: 1,
      defaultBytes: { f32: [1.25, -2.5], u32: [101, 202], u16: [11, 22], u8: [1, 2] },
      slots: [{ name: 't0', kind: 'text', targetType: 'u32', byteOffset: 4, intrinsicWidthIsolation: true, min: 0, max: 9999, param0: 42 }],
      states: [{ stateId: 100, patches: [[0, 'f32', 0.75]] }],
    }],
  });
}

function sectionView(bytes, sectionType) {
  const container = openContainer(bytes);
  const section = container.sectionByType(sectionType);
  assert.ok(section, `missing section 0x${sectionType.toString(16)}`);
  return new DataView(bytes.buffer, bytes.byteOffset + section.byteOffset, section.byteLength);
}

function captureError(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected function to throw');
}

// Pre-M268/post-M268 canonical shas (see m268-normalize-cold.test.mjs GOLDEN).
const GOLDEN = {
  air1Tpl0: '223c01da1317c2373c3db4021fcc75a1f1671659f818ed1cd620bfa812cf37b3',
  air1Subset10: '7a1111b004d296e42157817d05520e7f2fe4ab843e3549e61813dc9a04b7e292',
  air1Tpl0FontOpts: 'dff8f48659691a3d62cc9285808048f1307358ab393b01598376d0fff5fad6b0',
  decodeFull: '9af5c8fede23648de1d82bb0eabb899c3177674da9d592b713a05c600909de60',
};

test('M298: chain reuse is output-identical (canonical sha, incl. option-bearing call)', () => {
  const b = loadClashAir1();
  // First touch validates; every later call on the same range reuses.
  assert.equal(sha(normalizeAir1Bundle(b, { templateIndices: [0] })), GOLDEN.air1Tpl0);
  assert.equal(sha(normalizeAir1Bundle(b, { templateIndices: [0] })), GOLDEN.air1Tpl0);
  assert.equal(sha(normalizeAir1Bundle(b, { templateIndices: [0, 1, 2, 3, 4, 5, 7, 8, 9, 10] })), GOLDEN.air1Subset10);
  assert.equal(sha(decodeAir1WithM27(b)), GOLDEN.decodeFull);
  // Option-bearing normalize still passes materialize options through the
  // token path (fontSize/maxChars/charAdvance/renderTextNodes:false).
  const fontOpts = normalizeAir1Bundle(b, { templateIndices: [0], fontSize: 24, maxChars: 8, charAdvance: 10, renderTextNodes: false });
  assert.equal(sha(fontOpts), GOLDEN.air1Tpl0FontOpts);
  const firstText = fontOpts.templates[fontOpts.order[0]].nodes.find((n) => n.kind === 'text');
  assert.ok(firstText, 'expected a text node');
  assert.equal(firstText.fontSize, 24);
  assert.equal(firstText.maxChars, 8);
  assert.equal(firstText.charAdvance, 10);
});

test('M298: same-range views share one validation; clones and ranges do not', () => {
  const b = loadClashAir1();
  const c1 = counter();
  normalizeAir1Bundle(b, { templateIndices: [0], _diagnosticCounter: c1 });
  assert.equal(c1.validateCounts, 1, 'first call on a range validates exactly once');
  const c2 = counter();
  decodeAir1WithM27(b, { _diagnosticCounter: c2 });
  normalizeAir1Bundle(b, { templateIndices: [0], _diagnosticCounter: c2 });
  decodeAir1WithM27(b, { _diagnosticCounter: c2 });
  assert.equal(c2.validateCounts, undefined, 'decode+normalize chain on identical bytes must not revalidate');
  assert.equal(Object.keys(c2.decodeCounts).length, 11, 'decode telemetry still counts all templates');
  // A fresh view over the exact same range hits the same binding, as does
  // the bare ArrayBuffer.
  const sameRange = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  const c3 = counter();
  normalizeAir1Bundle(sameRange, { templateIndices: [0], _diagnosticCounter: c3 });
  assert.equal(c3.validateCounts, undefined, 'new view over same range reuses the context');
  const c4 = counter();
  normalizeAir1Bundle(b.buffer, { templateIndices: [0], _diagnosticCounter: c4 });
  assert.equal(c4.validateCounts, undefined, 'ArrayBuffer source reuses the context');
  // Byte-identical clone over a different buffer: never reused, fresh output.
  const clone = new Uint8Array(b);
  const c5 = counter();
  assert.equal(sha(normalizeAir1Bundle(clone, { templateIndices: [0], _diagnosticCounter: c5 })), GOLDEN.air1Tpl0);
  assert.equal(c5.validateCounts, 1, 'clone over a different buffer validates fresh');
  const c6 = counter();
  normalizeAir1Bundle(clone, { templateIndices: [0], _diagnosticCounter: c6 });
  assert.equal(c6.validateCounts, undefined, 'clone range itself is cached under its own buffer');
  // Different range over the same buffer (shifted view): fresh validation,
  // and its (garbage) bytes fail fresh validation instead of reusing.
  const shifted = new Uint8Array(b.buffer, b.byteOffset + 4, b.byteLength - 4);
  const c7 = counter();
  assert.throws(() => normalizeAir1Bundle(shifted, { _diagnosticCounter: c7 }), /openContainer/);
  assert.equal(c7.validateCounts, 1, 'shifted range validates fresh (and fails fresh)');
});

test('M298: error contract unchanged and failures are never cached', () => {
  const b = loadClashAir1();
  const c = counter();
  // Bad bytes: identical fresh-open error text, attempted every call on the
  // same buffer, so a cached failure would be caught by the count tooth.
  const bad = new Uint8Array(4);
  assert.throws(() => normalizeAir1Bundle(bad, { _diagnosticCounter: c }),
    (e) => e instanceof RangeError && e.message === 'openContainer: file too small for header (4 < 28)');
  assert.equal(c.validateCounts, 1);
  assert.throws(() => normalizeAir1Bundle(bad, { _diagnosticCounter: c }),
    /openContainer: file too small for header \(4 < 28\)/);
  assert.equal(c.validateCounts, 2, 'failed validation must not be cached for the same buffer');
  // A new view over that same failed range also retries rather than reusing.
  const badView = new Uint8Array(bad.buffer, bad.byteOffset, bad.byteLength);
  assert.throws(() => normalizeAir1Bundle(badView, { _diagnosticCounter: c }),
    /openContainer: file too small for header \(4 < 28\)/);
  assert.equal(c.validateCounts, 3, 'failed validation must not be cached for another view of the same range');
  // Zeroed buffer: bad-magic error keeps the fresh-open text.
  assert.throws(() => decodeAir1WithM27(new Uint8Array(64)), /openContainer: bad magic/);
  // Argument/order errors surface exactly as before the token wiring.
  assert.throws(() => normalizeAir1Bundle(b, { templateIndices: '0' }), /templateIndices\.map is not a function/);
  assert.throws(() => normalizeAir1Bundle(b, { templateIndices: 5 }), /templateIndices\.map is not a function/);
  assert.throws(() => normalizeAir1Bundle(b, { templateIndices: [99] }), TypeError);
  assert.throws(() => normalizeAir1Bundle(42), /air1: expected Uint8Array or ArrayBuffer/);
  assert.throws(() => normalizeAir1Bundle(b),
    /visibility slot 'FragmentSlot_1' byteOffset 2 != 0/);
  // The good range still works after all of the above (no cache poisoning).
  assert.equal(sha(normalizeAir1Bundle(b, { templateIndices: [0] })), GOLDEN.air1Tpl0);
});

test('M298: composite-label validation errors match fresh openTemplateDescriptors verbatim', () => {
  const base = syntheticPackage();

  // SEC_SLOT_META_EXT extFlags (u32 field 2) -> `${label} slot[0]` branch.
  const extFlagsBad = new Uint8Array(base);
  sectionView(extFlagsBad, 0x0021).setUint32(2 * 4, 0x80000000, true);
  const extFresh = captureError(() => openTemplateDescriptors(extFlagsBad));
  const extAdapter = captureError(() => normalizeAir1Bundle(extFlagsBad, { templateIndices: [0] }));
  assert.equal(extAdapter.constructor, extFresh.constructor);
  assert.equal(extAdapter.message, extFresh.message);
  assert.equal(extAdapter.message, 'openTemplateDescriptors slot[0]: unknown SEC_SLOT_META_EXT flags 0x80000000');

  // SEC_TEMPLATE_EXT f32ByteLength (u32 field 5) -> `${label} template[0] default f32 block` branch.
  const blockBad = new Uint8Array(base);
  sectionView(blockBad, 0x0020).setUint32(5 * 4, 1000000, true);
  const blockFresh = captureError(() => openTemplateDescriptors(blockBad));
  const blockAdapter = captureError(() => normalizeAir1Bundle(blockBad, { templateIndices: [0] }));
  assert.equal(blockAdapter.constructor, blockFresh.constructor);
  assert.equal(blockAdapter.message, blockFresh.message);
  assert.equal(blockAdapter.message, 'openTemplateDescriptors template[0] default f32 block: range [0, 1000000) out of bounds of size 8');

  // SEC_STATE_PATCH_OPS valueType (u32 at entry +4) -> `${label} statePatch[0](stateId=100)` branch.
  const patchBad = new Uint8Array(base);
  sectionView(patchBad, 0x0008).setUint32(4, 99, true);
  const patchFresh = captureError(() => openTemplateDescriptors(patchBad));
  const patchAdapter = captureError(() => normalizeAir1Bundle(patchBad, { templateIndices: [0] }));
  assert.equal(patchAdapter.constructor, patchFresh.constructor);
  assert.equal(patchAdapter.message, patchFresh.message);
  assert.equal(patchAdapter.message, 'openTemplateDescriptors statePatch[0](stateId=100) entry[0]: unsupported patch valueType 99 (expected 1..6)');
});

test('M298: cold chain timing — same-bytes chain beats cloned-bytes chain (fresh process)', () => {
  const air1Path = resolve(TEST_DIR, '..', '..', 'reports', 'compiled-ir', 'bin', 'clash-royale.air1');
  const adapterUrl = pathToFileURL(resolve(TEST_DIR, '..', '..', 'prototypes', 'mountir', 'air1-loader-adapter.mjs')).href;
  const script = `
    import { readFileSync } from 'node:fs';
    import { performance } from 'node:perf_hooks';
    const { normalizeAir1Bundle, decodeAir1WithM27 } = await import(${JSON.stringify(adapterUrl)});
    const buf = readFileSync(${JSON.stringify(air1Path)});
    const b = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    function medianOf(samples) { const s = [...samples].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; }
    // Cold first chain on a fresh process: decode then normalize same bytes.
    let t0 = performance.now();
    decodeAir1WithM27(b);
    normalizeAir1Bundle(b, { templateIndices: [0] });
    const coldChain = performance.now() - t0;
    // Warm interleaved medians: same-buffer chain vs cloned-buffer chain
    // (clone can never reuse, so it pays full validation per call).
    const same = []; const cloned = [];
    for (let i = 0; i < 21; i += 1) {
      let s = performance.now(); decodeAir1WithM27(b); normalizeAir1Bundle(b, { templateIndices: [0] }); same.push(performance.now() - s);
      const c = new Uint8Array(b);
      s = performance.now(); decodeAir1WithM27(b); normalizeAir1Bundle(c, { templateIndices: [0] }); cloned.push(performance.now() - s);
    }
    console.log(JSON.stringify({ coldChain, same: medianOf(same), cloned: medianOf(cloned) }));
  `;
  let sameMs = Infinity;
  let clonedMs = Infinity;
  let coldMs = Infinity;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30000 });
    const parsed = JSON.parse(out.trim().split('\n').pop());
    if (parsed.same < sameMs) { sameMs = parsed.same; clonedMs = parsed.cloned; coldMs = parsed.coldChain; }
    if (sameMs < clonedMs) break;
  }
  assert.ok(sameMs < clonedMs,
    `same-bytes chain median=${sameMs.toFixed(3)}ms must beat cloned-bytes chain=${clonedMs.toFixed(3)}ms (cold chain=${coldMs.toFixed(3)}ms)`);
});
