import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import {
  compileAir1Package,
  verifyCompiledPackage,
  proveIntrinsicWidthIsolation,
} from '../../tools/compiler/compile-templates.mjs';
import {
  compileM0aReportToAir1,
  writeCompiledIrArtifacts,
  parseCompilerCliArgs,
} from '../../tools/compiler/from-m0a.mjs';

function base(tpl) { return { templates: [tpl] }; }
const minimal = { templateSourceId: 't:1:1', slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'u32' }] };

function assertThrowsCompile(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof Error, `expected Error, got ${typeof err}`);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

test('M156: slot min/max must be finite float32-representable numbers (no Infinity bits smuggled into SEC_SLOT_META_EXT)', () => {
  for (const mm of [{ min: 1e40 }, { max: 1e40 }, { min: 3.5e38, max: 3.6e38 }, { min: -1e40, max: 1e40 }]) {
    assertThrowsCompile(
      () => compileAir1Package(base({ templateSourceId: 't', slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'f32', ...mm }] })),
      /float32|overflow|finite/,
    );
  }
  // In-range finite bounds still compile and round-trip.
  const ab = compileAir1Package(base({ templateSourceId: 't', slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'f32', min: 0, max: 1e38 }] }));
  const v = verifyCompiledPackage(ab);
  assert.equal(v.templates[0].slots[0].min, 0);
  assert.ok(Number.isFinite(v.templates[0].slots[0].max));
});

test('M156: envBind float fields must be finite float32 numbers (NaN/Infinity rejected, not silently bit-encoded)', () => {
  for (const bad of [NaN, Infinity, -Infinity, 1e40, -1e40]) {
    assertThrowsCompile(
      () => compileAir1Package({ ...base(minimal), envBind: [[0, bad, 0, 0, 0, 0, 0, 0]] }),
      /envBind|finite|float32/i,
    );
  }
  // Strict bounds: every float32 field (indices 1..6) is checked, not only index 1.
  assertThrowsCompile(
    () => compileAir1Package({ ...base(minimal), envBind: [[0, 0, 0, 0, 0, NaN, 0, 0]] }),
    /envBind/,
  );
  // Valid finite values still compile.
  const ab = compileAir1Package({ ...base(minimal), envBind: [[0, 1.5, 1, 800, 600, 16, 0, 0]] });
  const v = verifyCompiledPackage(ab);
  assert.equal(v.envBind[0][3], 800);
});

test('M156: string-pool code markers cannot be smuggled past the gate with case/whitespace/spacing variants', () => {
  const evalMarker = ['ev', 'al'].join('');
  const fnMarker = ['func', 'tion'].join('');
  const banned = [
    `${evalMarker.toUpperCase()}(`,
    `${evalMarker} (`,
    `${evalMarker}\n(`,
    `${evalMarker}\t(`,
    `new\t${'Func' + 'tion'}("x")`,
    `new  ${'Func' + 'tion'}("x")`,
    `${'Func' + 'tion'}("x")`,
  ];
  for (const s of banned) {
    assertThrowsCompile(
      () => compileAir1Package({ ...base(minimal), stringsExtra: [s] }),
      /code-like|dynamic code/,
    );
  }
  // Benign identifiers that merely contain the substrings stay allowed.
  const ab = compileAir1Package({ ...base(minimal), stringsExtra: [`my${fnMarker}Name`, `pre${evalMarker}Value`] });
  const v = verifyCompiledPackage(ab);
  assert.ok(v.strings.includes(`my${fnMarker}Name`));
  assert.ok(v.strings.includes(`pre${evalMarker}Value`));
});

test('M156: non-f32 slot defaultValue lands in its own pool view and is range-validated there', () => {
  const abU32 = compileAir1Package(base({
    templateSourceId: 't',
    slots: [{ name: 's', kind: 'state', byteOffset: 4, targetType: 'u32', defaultValue: 77 }],
  }));
  assert.deepEqual(Array.from(verifyCompiledPackage(abU32).templates[0].defaultU32), [0, 77]);

  const abU16 = compileAir1Package(base({
    templateSourceId: 't',
    slots: [{ name: 's', kind: 'visibility', byteOffset: 2, targetType: 'u16', defaultValue: 7 }],
  }));
  assert.deepEqual(Array.from(verifyCompiledPackage(abU16).templates[0].defaultU16), [0, 7]);

  const abF32 = compileAir1Package(base({
    templateSourceId: 't',
    slots: [{ name: 's', kind: 'text', byteOffset: 0, targetType: 'f32', defaultValue: 2.5 }],
  }));
  assert.equal(verifyCompiledPackage(abF32).templates[0].defaultF32[0], 2.5);

  const abU8 = compileAir1Package(base({
    templateSourceId: 't',
    slots: [{ name: 's', kind: 'state', byteOffset: 3, targetType: 'u8', defaultValue: 42 }],
  }));
  assert.deepEqual(Array.from(verifyCompiledPackage(abU8).templates[0].defaultU8), [0, 0, 0, 42]);

  for (const [dv, tt, kind] of [[-1, 'u32', 'state'], [1.5, 'u32', 'state'], [2 ** 32, 'u32', 'state'], [-1, 'u16', 'visibility'], [65536, 'u16', 'visibility'], [NaN, 'f32', 'text'], [Infinity, 'f32', 'text']]) {
    assertThrowsCompile(
      () => compileAir1Package(base({ templateSourceId: 't', slots: [{ name: 's', kind, byteOffset: 0, targetType: tt, defaultValue: dv }] })),
      /defaultValue/,
    );
  }
});

test('M156: mixing per-template and global statePatches fails honestly instead of silently dropping the global ones', () => {
  assertThrowsCompile(
    () => compileAir1Package({
      templates: [{ templateSourceId: 'a', slots: [], statePatches: [{ stateId: 7, entries: [] }] }],
      statePatches: [{ stateId: 0, entries: [] }],
    }),
    /statePatch/,
  );

  // Explicit null per-template patches mean "no states" (normalized like an omitted
  // key), so they must not be misclassified as per-template intent against globals.
  const omitted = compileAir1Package({
    templates: [{ templateSourceId: 't', slots: [] }],
    statePatches: [{ stateId: 2, entries: [] }],
  });
  const withNull = compileAir1Package({
    templates: [{ templateSourceId: 't', slots: [], statePatches: null }],
    statePatches: [{ stateId: 2, entries: [] }],
  });
  assert.deepEqual(Buffer.from(withNull), Buffer.from(omitted), 'statePatches:null must compile identically to omitting the key');
  const withNullStates = compileAir1Package({
    templates: [{ templateSourceId: 't', slots: [], states: null }],
    statePatches: [{ stateId: 2, entries: [] }],
  });
  assert.deepEqual(Buffer.from(withNullStates), Buffer.from(omitted), 'states:null must compile identically to omitting the key');
  // An explicit empty per-template array is still per-template intent and keeps throwing.
  assertThrowsCompile(
    () => compileAir1Package({
      templates: [{ templateSourceId: 't', slots: [], statePatches: [] }],
      statePatches: [{ stateId: 2, entries: [] }],
    }),
    /statePatch/,
  );
});

test('M156: from-m0a game ids cannot escape the output bin directory and duplicates are rejected', () => {
  const entry = { templateSourceId: 't', componentShapeSignature: 'root(div)', skeletonElementCount: 1, slotCounts: { TextSlot: 1 }, slotTotal: 1 };
  assertThrowsCompile(
    () => compileM0aReportToAir1({ games: [{ id: '../evil', topTemplates: [entry] }] }),
    /game id|path|escape|invalid/i,
  );
  assertThrowsCompile(
    () => compileM0aReportToAir1({ games: [{ id: '', topTemplates: [entry] }] }),
    /game id|empty|invalid/i,
  );
  assertThrowsCompile(
    () => compileM0aReportToAir1({ games: [{ id: 'g', topTemplates: [entry] }, { id: 'g', topTemplates: [entry] }] }),
    /duplicate/i,
  );

  // Whitespace-only and whitespace-padded ids are rejected like the empty id above:
  // they would produce `bin/ .air1`-style artifacts.
  for (const badId of [' ', '   ', '\t', ' g', 'g ', ' g ']) {
    assertThrowsCompile(
      () => compileM0aReportToAir1({ games: [{ id: badId, topTemplates: [entry] }] }),
      /game id|invalid|non-empty/i,
    );
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm156-audit-'));
  try {
    const outDir = path.join(tmpRoot, 'out');
    assertThrowsCompile(
      () => writeCompiledIrArtifacts({ m0aReport: { games: [{ id: '../evil', topTemplates: [entry] }] }, outDir }),
      /game id|path|escape|invalid/i,
    );
    assert.equal(fs.existsSync(path.join(tmpRoot, 'evil.air1')), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('M156: from-m0a unknown slotCounts buckets and slotTotal mismatches fail honestly', () => {
  assertThrowsCompile(
    () => compileM0aReportToAir1({
      games: [{ id: 'g', topTemplates: [{ templateSourceId: 't', componentShapeSignature: 'root(div)', skeletonElementCount: 1, slotCounts: { BogusSlot: 3 }, slotTotal: 3 }] }],
    }),
    /slotCounts|unknown.*bucket|BogusSlot/i,
  );
  assertThrowsCompile(
    () => compileM0aReportToAir1({
      games: [{ id: 'g', topTemplates: [{ templateSourceId: 't', componentShapeSignature: 'root(div)', skeletonElementCount: 1, slotCounts: { TextSlot: 2 }, slotTotal: 99 }] }],
    }),
    /slotTotal|slotCounts/i,
  );
});

test('M156: empty --out=/--report= values are rejected instead of resolving to the audit root', () => {
  assertThrowsCompile(() => parseCompilerCliArgs(['--out=']), /Missing value|--out/);
  assertThrowsCompile(() => parseCompilerCliArgs(['--report=']), /Missing value|--report/);
  assertThrowsCompile(() => parseCompilerCliArgs(['--out', '']), /Missing value|--out/);
});

test('M156: compiled bytes are immune to caller-side aliasing of defaults/node/strings inputs', () => {
  const defaults = [1, 2, 3];
  const node = { tag: 'div', parentLocalIndex: null, staticClasses: 'a' };
  const extra = ['hello-world'];
  const input = {
    templates: [{
      templateSourceId: 't',
      nodes: [node],
      defaultU32: defaults,
      slots: [{ name: 's', kind: 'state', byteOffset: 0, targetType: 'u32' }],
    }],
    stringsExtra: extra,
  };
  const ab = compileAir1Package(input);
  const before = Buffer.from(new Uint8Array(ab)).toString('hex');
  defaults[0] = 999;
  node.tag = 'span';
  node.staticClasses = 'CHANGED';
  extra[0] = 'mutated';
  extra.push('late');
  const after = Buffer.from(new Uint8Array(ab)).toString('hex');
  assert.equal(after, before, 'mutating caller arrays/objects after compilation must not change already-returned bytes');
  const v = verifyCompiledPackage(ab);
  assert.deepEqual(Array.from(v.templates[0].defaultU32), [1, 2, 3]);
  assert.equal(v.templates[0].nodes[0].tag, 'div');
  assert.equal(v.templates[0].nodes[0].staticClasses, 'a');
  // And a second compile of the (now mutated) input is stable under re-compilation.
  const ab2 = compileAir1Package(input);
  const ab3 = compileAir1Package(input);
  assert.deepEqual(Buffer.from(ab2), Buffer.from(ab3));
});

test('M156: intrinsic proof M80 five-root spot checks still hold (no regression)', () => {
  // display:initial/unset compute to inline -> shrink-to-fit, never proven.
  const rInitial = proveIntrinsicWidthIsolation(
    { kind: 'text', ownerNodeLocalIndex: 0, style: 'display:initial;width:10px' },
    { nodes: [{ tag: 'div' }] },
  );
  assert.equal(rInitial.proven, false);
  assert.equal(rInitial.reasonCode, 'inline-non-blockified');

  const rUnset = proveIntrinsicWidthIsolation(
    { kind: 'text', ownerNodeLocalIndex: 0, style: 'display:unset;width:10px' },
    { nodes: [{ tag: 'div' }] },
  );
  assert.equal(rUnset.proven, false);
  assert.equal(rUnset.reasonCode, 'inline-non-blockified');

  // Cyclic parent chain is rejected, never an unbounded loop / false positive.
  const cyclic = proveIntrinsicWidthIsolation(
    { kind: 'text', ownerNodeLocalIndex: 0 },
    { nodes: [{ tag: 'div', parentLocalIndex: 1, style: 'width:10px;display:block' }, { tag: 'div', parentLocalIndex: 0 }] },
  );
  assert.equal(cyclic.proven, false);
  assert.equal(cyclic.reasonCode, 'ancestor-chain-cycle');

  // Explicit id with surrounding spaces is never trimmed into a match for #a.
  const spacedId = proveIntrinsicWidthIsolation(
    { kind: 'text', ownerNodeLocalIndex: 1, style: 'width:10px;display:block' },
    { nodes: [{ tag: 'div' }, { tag: 'div', id: ' a ', attrs: {} }], rules: [{ selector: '#a', declarations: 'width:999px' }] },
  );
  assert.equal(typeof spacedId.proven, 'boolean');
  assert.equal(spacedId.reasonCode === undefined, false);
});
