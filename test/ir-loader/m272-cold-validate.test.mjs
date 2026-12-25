// M272: validate-once context + hot-path dedup in src/ir-loader must keep
// outputs and error contracts byte-identical while removing redundant
// whole-package revalidation. Pins canonical shas captured pre-M272
// (wt-272 base 655051a, Node v24.15.0) for the real clash-royale AIR1 and
// a synthetic multi-template package; proves context isolation (no
// cross-content confusion), error-contract preservation, and a structural
// call-count/timing tooth (context opens skip revalidation entirely).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildTemplatePackage,
  createValidatedContext,
  openTemplateDescriptors,
  openTemplatePackage,
  validatePackage,
} from '../../src/ir-loader/index.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));

function canon(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Map) return { __map: [...value.entries()].map(([k, v]) => [k, canon(v, seen)]) };
  if (value instanceof Set) return { __set: [...value].sort() };
  if (ArrayBuffer.isView(value)) return { __tv: value.constructor.name, arr: Array.from(value) };
  if (value instanceof ArrayBuffer) return { __ab: Buffer.from(value).toString('hex') };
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

function syntheticPackage() {
  return buildTemplatePackage({
    schemaHash: 0x01020304,
    engineHash: 0x05060708,
    fontProfileHash: 0x11223344,
    strings: ['s0', 'src/main.ts:1:1', 'v1'],
    templates: [
      {
        templateKey: 'card:hand',
        templateSourceId: 'src/main.ts:428:10',
        variantKey: 'hand',
        nodeCount: 2,
        defaultBytes: { f32: [1.25, -2.5], u32: [101, 202], u16: [11, 22], u8: [1, 2] },
        slots: [
          { name: 't0', kind: 'text', targetType: 'u32', byteOffset: 4, intrinsicWidthIsolation: true, min: 0, max: 9999, param0: 42 },
          { name: 'p0', type: 'progress', targetType: 'f32', byteOffset: 0, min: 0, max: 1 },
        ],
        states: [{ stateId: 100, patches: [[0, 'f32', 0.75]] }],
      },
      {
        templateKeyU32: 0xfeed1234,
        templateId: 900,
        nodeCount: 1,
        defaultBytes: { f32: [9.5], u32: [7], u16: [], u8: [0xff] },
        slots: [{ name: 't1', type: 'text', targetType: 'f32', byteOffset: 0, min: -1.5, max: 2.5 }],
        states: [],
      },
    ],
  });
}

// Pre-M272 canonical shas (captured 2026-12-25, Node v24.15.0, base 655051a).
// If any changes, the M272 optimization changed output — investigate.
const GOLDEN = {
  validateClash: '2a629754c85c98ea7534c0364be0fd7df5db8e78e50f0bdef7fc96215f8c3cc2',
  descriptorsClash: 'e2a7540ecb7294c9e98353c223f601e40af77f14178602e1e8e4693a5375d390',
  pkgClashTpl0: '5287e708a53cd60facc6b037ecbeb16e8a81bd4669ac9cc26bb332bee7eba600',
  pkgClashById: '300e9834c65ad45eb86e39c9af90219ca559a8f80be3ffb36f2832be0cfaaaf5',
  validateSyn: 'd19097341b5711617185e821b77390222950d2e4137d359d4f42f4c652c5ec15',
  descriptorsSyn: 'b3e9791f98574d54acec6936f6c24ae4951088ed01f5051f5d1b31b9120759fe',
  pkgSynTpl0: 'b4d6dcf51ef1cd0592d93c83a6740b411e96940a108152ed4ae68b10643a0e81',
  pkgSynTpl1: 'd1f1d07a6bbdcf56d32feaf725d4d5ae0721047e8d0bba3c53cec1cae771703d',
};

test('M272: fresh opens stay canonical-identical (clash + synthetic)', () => {
  const clash = loadClashAir1();
  assert.equal(sha(validatePackage(clash)), GOLDEN.validateClash);
  assert.equal(sha(openTemplateDescriptors(clash)), GOLDEN.descriptorsClash);
  assert.equal(sha(openTemplatePackage(clash, { templateIndex: 0 })), GOLDEN.pkgClashTpl0);
  const byId = openTemplatePackage(clash, { templateId: openTemplateDescriptors(clash)[1].templateId });
  assert.equal(sha(byId), GOLDEN.pkgClashById);

  const syn = syntheticPackage();
  assert.equal(sha(validatePackage(syn)), GOLDEN.validateSyn);
  assert.equal(sha(openTemplateDescriptors(syn)), GOLDEN.descriptorsSyn);
  assert.equal(sha(openTemplatePackage(syn, { templateIndex: 0 })), GOLDEN.pkgSynTpl0);
  assert.equal(sha(openTemplatePackage(syn, { templateIndex: 1 })), GOLDEN.pkgSynTpl1);
  assert.equal(sha(openTemplatePackage(syn, { templateKeyU32: 0xfeed1234 })), GOLDEN.pkgSynTpl1);
});

test('M272: validated-context opens are canonical-identical to fresh opens', () => {
  const clash = loadClashAir1();
  const ctx = createValidatedContext(clash);
  assert.equal(sha(validatePackage(clash, { validatedContext: ctx })), GOLDEN.validateClash);
  assert.equal(sha(openTemplateDescriptors(clash, { validatedContext: ctx })), GOLDEN.descriptorsClash);
  assert.equal(sha(openTemplatePackage(clash, { templateIndex: 0, validatedContext: ctx })), GOLDEN.pkgClashTpl0);
  // Selector resolution still applies on top of the reused context.
  assert.equal(sha(openTemplatePackage(clash, { templateIndex: 5, validatedContext: ctx })),
    sha(openTemplatePackage(clash, { templateIndex: 5 })));

  const syn = syntheticPackage();
  const sctx = createValidatedContext(syn);
  assert.equal(sha(openTemplateDescriptors(syn, { validatedContext: sctx })), GOLDEN.descriptorsSyn);
  assert.equal(sha(openTemplatePackage(syn, { templateIndex: 1, validatedContext: sctx })), GOLDEN.pkgSynTpl1);
  // copy mode still copies (does not alias) when reusing a context.
  const copied = openTemplatePackage(syn, { templateIndex: 0, copy: true, validatedContext: sctx });
  assert.equal(sha(copied), GOLDEN.pkgSynTpl0);
  assert.notEqual(copied.defaultBytes.f32.buffer, syn.buffer);
});

test('M272: contexts never confuse distinct byte contents', () => {
  const clash = loadClashAir1();
  const syn = syntheticPackage();
  const clashCtx = createValidatedContext(clash);
  const synCtx = createValidatedContext(syn);
  // Opening with the *other* package's context is a source mismatch: the
  // token path refuses to stand in for different bytes (M272-R3 source
  // binding: buffer + byteOffset + byteLength). The two contexts stay
  // isolated from each other on their own sources.
  assert.throws(() => openTemplateDescriptors(syn, { validatedContext: clashCtx }),
    /openTemplateDescriptors: options\.validatedContext was created from different source bytes/);
  assert.throws(() => openTemplateDescriptors(clash, { validatedContext: synCtx }),
    /openTemplateDescriptors: options\.validatedContext was created from different source bytes/);
  assert.throws(() => validatePackage(syn, { validatedContext: clashCtx }),
    /validatePackage: options\.validatedContext was created from different source bytes/);
  assert.throws(() => validatePackage(null, { validatedContext: clashCtx }),
    /validatePackage: options\.validatedContext was created from different source bytes/);
  assert.throws(() => openTemplatePackage(undefined, { validatedContext: clashCtx }),
    /openTemplatePackage: options\.validatedContext was created from different source bytes/);
  // Byte-identical copies over a *different* buffer are mismatches too:
  // binding is by buffer identity, not by byte content.
  const clone = new Uint8Array(clash);
  assert.throws(() => openTemplateDescriptors(clone, { validatedContext: clashCtx }),
    /was created from different source bytes/);
  // A different view (range) over the same buffer is a mismatch as well.
  const sub = clash.subarray(0, clash.byteLength - 4);
  assert.throws(() => openTemplatePackage(sub, { validatedContext: clashCtx }),
    /was created from different source bytes/);
  // Fresh opens of each input still return their own contents.
  assert.equal(sha(openTemplateDescriptors(clash)), GOLDEN.descriptorsClash);
  assert.equal(sha(openTemplateDescriptors(syn)), GOLDEN.descriptorsSyn);
  // Tampered bytes still fail fresh validation (no identity caching to bypass it).
  const tampered = new Uint8Array(clash);
  tampered[200] ^= 0xff;
  assert.throws(() => validatePackage(tampered), /openContainer|SEC_|slot|template|state/i);
  assert.throws(() => createValidatedContext(tampered), /openContainer|SEC_|slot|template|state/i);
});

test('M272: token path still honors the same source (new view over the same range)', () => {
  const clash = loadClashAir1();
  const ctx = createValidatedContext(clash);
  // A fresh Uint8Array view over the exact same buffer range is the same
  // source binding (buffer + byteOffset + byteLength) and may reuse the token.
  const sameRange = new Uint8Array(clash.buffer, clash.byteOffset, clash.byteLength);
  assert.equal(sha(openTemplateDescriptors(sameRange, { validatedContext: ctx })), GOLDEN.descriptorsClash);
  // The ArrayBuffer itself is the same binding too.
  assert.equal(sha(validatePackage(clash.buffer, { validatedContext: ctx })), GOLDEN.validateClash);
  // Context created from the ArrayBuffer binds the same range.
  const abCtx = createValidatedContext(clash.buffer);
  assert.equal(sha(openTemplateDescriptors(clash, { validatedContext: abCtx })), GOLDEN.descriptorsClash);
  assert.equal(sha(openTemplateDescriptors(sameRange, { validatedContext: abCtx })), GOLDEN.descriptorsClash);
});

test('M272: token path re-checks expected hashes and expectedVersion (no silent skip)', () => {
  const clash = loadClashAir1();
  const ctx = createValidatedContext(clash);
  // Wrong expectations throw exactly what a fresh open throws.
  assert.throws(() => validatePackage(clash, { validatedContext: ctx, expected: { schemaHash: 0xdeadbeef } }),
    /validatePackage: schemaHash mismatch \(container header 0x[0-9a-f]{8} != expected 0xdeadbeef\)/);
  assert.throws(() => validatePackage(clash, { validatedContext: ctx, expectedVersion: 99 }),
    /openContainer: unsupported formatVersion 1 \(expected 99\)/);
  assert.throws(() => openTemplatePackage(clash, { validatedContext: ctx, engineHash: 0xdeadbeef }),
    /openTemplatePackage: engineHash mismatch/);
  assert.throws(() => openTemplateDescriptors(clash, { validatedContext: ctx, fontProfileHash: 0xdeadbeef }),
    /openTemplateDescriptors: fontProfileHash mismatch/);
  // Correct expectations pass: the real header values (and the version the
  // package actually carries) behave like a fresh open.
  const info = validatePackage(clash);
  assert.equal(validatePackage(clash, {
    validatedContext: ctx,
    expected: { schemaHash: info.schemaHash, engineHash: info.engineHash, fontProfileHash: info.fontProfileHash },
  }).valid, true);
  assert.equal(validatePackage(clash, { validatedContext: ctx, expectedVersion: 1 }).valid, true);
  assert.equal(validatePackage(clash, { validatedContext: ctx, expectedVersion: info.formatVersion }).valid, true);
});

test('M272: validatedContext error contract (bogus token, selector errors, label prefixes)', () => {
  const clash = loadClashAir1();
  const ctx = createValidatedContext(clash);
  // Bogus tokens are rejected with the calling API's label, not silently ignored.
  assert.throws(() => openTemplatePackage(clash, { validatedContext: {} }),
    /openTemplatePackage: options\.validatedContext is not a context returned by createValidatedContext/);
  assert.throws(() => validatePackage(clash, { validatedContext: 'nope' }),
    /validatePackage: options\.validatedContext is not a context/);
  assert.throws(() => openTemplateDescriptors(clash, { validatedContext: 42 }),
    /openTemplateDescriptors: options\.validatedContext is not a context/);
  // Selector errors keep their fresh-open messages on the context path.
  assert.throws(() => openTemplatePackage(clash, { templateIndex: 999, validatedContext: ctx }),
    /out of range \[0, 11\)/);
  assert.throws(() => openTemplatePackage(clash, { templateId: 424242, validatedContext: ctx }),
    /not found in package \(11 templates\)/);
  // Fresh-open error contract unchanged (labels, ranges).
  assert.throws(() => openTemplatePackage(clash, { templateIndex: 999 }),
    /openTemplatePackage: templateIndex 999 out of range \[0, 11\)/);
  const corrupt = new Uint8Array(clash);
  corrupt[40] ^= 0xff;
  assert.throws(() => validatePackage(corrupt),
    /openContainer: section\[0\] byteOffset 439 is not 4-byte aligned/);
  // A valid context still yields the ok-shape summary on the reused path.
  assert.equal(validatePackage(clash, { validatedContext: ctx }).valid, true);
});

test('M272: context reuse skips whole-package revalidation (timing tooth)', () => {
  const clash = loadClashAir1();
  const ctx = createValidatedContext(clash);
  // Warm both paths equally, then interleave-sample the median of 11 opens.
  for (let i = 0; i < 5; i += 1) {
    for (let t = 0; t < 11; t += 1) openTemplatePackage(clash, { templateIndex: t });
    for (let t = 0; t < 11; t += 1) openTemplatePackage(clash, { templateIndex: t, validatedContext: ctx });
  }
  const fresh = [];
  const reused = [];
  for (let i = 0; i < 21; i += 1) {
    let t0 = performance.now();
    for (let t = 0; t < 11; t += 1) openTemplatePackage(clash, { templateIndex: t });
    fresh.push(performance.now() - t0);
    t0 = performance.now();
    for (let t = 0; t < 11; t += 1) openTemplatePackage(clash, { templateIndex: t, validatedContext: ctx });
    reused.push(performance.now() - t0);
  }
  const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  const freshMed = median(fresh);
  const reusedMed = median(reused);
  // Measured 2026-12-25 (Node v24.15.0, this host): fresh median ~0.43-0.51ms
  // vs reused ~0.03ms (14x). Require reused < fresh/3 with a generous absolute
  // guard — a regression that revalidates per open collapses the ratio to ~1.
  assert.ok(reusedMed < freshMed / 3,
    `11x openTemplatePackage via context median=${reusedMed.toFixed(3)}ms must be < fresh/3=${(freshMed / 3).toFixed(3)}ms (fresh=${freshMed.toFixed(3)}ms)`);
  assert.ok(reusedMed < 0.25,
    `11x openTemplatePackage via context median=${reusedMed.toFixed(3)}ms must stay < 0.25ms`);
});

test('M272: descriptor views still alias source (zero-copy) on both paths', () => {
  const clash = loadClashAir1();
  const fresh = openTemplatePackage(clash, { templateIndex: 0 });
  const ctx = createValidatedContext(clash);
  const reused = openTemplatePackage(clash, { templateIndex: 0, validatedContext: ctx });
  assert.equal(fresh.sourceBuffer, clash.buffer);
  assert.equal(reused.sourceBuffer, clash.buffer);
  assert.equal(reused.defaultBytes.f32.buffer, clash.buffer);
  assert.equal(reused.stringPool.offsets.buffer, clash.buffer);
});
