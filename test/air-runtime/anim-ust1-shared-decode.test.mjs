import test from 'node:test';
import assert from 'node:assert/strict';

import {
  asv2ToUst1,
  decodeUst1,
  decodeUst1Clearable,
  decodeUst1FrozenShared,
  encodeUst1,
} from '../../src/air-contracts/ust1-codec.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_V2_ANIMATION_DIRECTION,
  SIDE_V2_ANIMATION_ENTRY_KIND,
  SIDE_V2_FILL_MODE,
  SIDE_V2_ITERATION_KIND,
  SIDE_V2_PLAY_STATE,
  createSideTables,
  getStyleRecordV2Interner,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  ANIM_KERNEL_ERROR,
  AnimKernelAdapterError,
  decodeOutputSideTables,
  packUst1SideTables,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';

const len = (unit, value, pxTerm = 0) => ({ unit, value, pxTerm });
const axis = (kind, keyword, unit, value, pxTerm = 0) => ({ kind, keyword, unit, value, pxTerm });
const col = (r, g, b, a) => [r, g, b, a];
const trk = (kind, unit, value, extra = {}) => ({
  kind, unit, value, pxTerm: 0, countKind: 0, count: 0, min: null, max: null, fitValue: null, tracks: [], nameIds: [], ...extra,
});

function emptyTables() {
  return {
    gradients: [], shadows: [], transforms: [], clipShapes: [], filters: [], backdropFilters: [],
    backgroundLayers: [], gridTracks: [], animations: [], textExtras: [], tableStyles: [], images: [],
  };
}

function richTables() {
  const zeroLen = len(0, 0, 0);
  const zeroAxis = axis(0, 0, 0, 0, 0);
  const zeroColor = col(0, 0, 0, 0);
  return {
    gradients: [
      {
        kind: 1, angle: len(1, 45, 0), center: { x: len(8, 10, 5), y: len(1, 20, 0) }, end: { x: len(1, 30, 0), y: len(8, 0, 2) },
        shape: 1, sizeKind: 1, sizeX: len(1, 100, 0), sizeY: len(8, 50, 3),
        stops: [
          { offset: len(1, 0, 0), color: col(1, 0, 0, 1) },
          { offset: len(8, 50, 2), color: col(0, 0.5, 1, 0.25) },
        ],
      },
      {
        kind: 2, angle: zeroLen, center: { x: len(1, 5, 0), y: len(1, 6, 0) }, end: { x: len(1, 7, 0), y: len(1, 8, 0) },
        shape: 2, sizeKind: 3, sizeX: zeroLen, sizeY: zeroLen,
        stops: [{ offset: zeroLen, color: col(1, 1, 1, 1) }],
      },
    ],
    shadows: [
      { target: 1, layers: [{ offsetX: 1, offsetY: 2, blur: 3, spread: 0, color: col(0, 0, 0, 0.5), inset: false }] },
      {
        target: 3, boxLayers: 1, textLayers: 1,
        layers: [
          { offsetX: -1, offsetY: -2, blur: 4, spread: 1, color: col(0.1, 0.2, 0.3, 0.4), inset: false },
          { offsetX: 0, offsetY: 0, blur: 0, spread: 0, color: col(1, 1, 1, 0.8), inset: true },
        ],
      },
    ],
    transforms: [
      {
        matrix: [1, 0, 0, 1, 10.5, -20.25], originX: len(1, 0, 0), originY: len(1, 2, 0), originZ: zeroLen,
        translatePercentX: 0, translatePercentY: 0, perspective: len(1, 500, 0),
      },
      {
        matrix: [2, 0, 0, 2, 0, 0], originX: len(8, 4, 1), originY: len(1, 0, 0), originZ: len(1, 3, 0),
        translatePercentX: 12.5, translatePercentY: -3.25, translatePercentCrossX: 1.5, translatePercentCrossY: -0.5, perspective: zeroLen,
      },
      {
        matrix: [0.5, -0.5, 0.5, 0.5, 1, 2], originX: len(8, 10, 0), originY: len(8, 20, 0), originZ: zeroLen,
        translatePercentX: -7.5, translatePercentY: 9.25, translatePercentCrossX: 0, translatePercentCrossY: 0, perspective: zeroLen,
      },
    ],
    clipShapes: [
      {
        kind: 1, fillRule: 1, points: [{ x: len(1, 0, 0), y: len(1, 0, 0) }, { x: len(1, 10, 0), y: len(1, 0, 0) }, { x: len(8, 5, 1), y: len(1, 10, 0) }],
        insetTop: zeroLen, insetRight: zeroLen, insetBottom: zeroLen, insetLeft: zeroLen, roundHorizontal: [], roundVertical: [],
        radius: zeroAxis, radiusX: axis(1, 0, 1, 5, 0), radiusY: axis(2, 3, 0, 0, 0), positionX: zeroAxis, positionY: axis(1, 2, 0, 0, 0),
        refBoxX: 0, refBoxY: 0, refBoxW: 100, refBoxH: 50,
      },
    ],
    filters: [
      { steps: [{ kind: 1, value: 0.5, resourceId: 0, shadowRef: 0, offsetX: 0, offsetY: 0, blur: 0, color: col(1, 1, 1, 1) }] },
    ],
    backdropFilters: [
      { steps: [{ kind: 5, value: 0.8, resourceId: 0, shadowRef: 0, offsetX: 0, offsetY: 0, blur: 0, color: col(1, 1, 1, 1) }] },
    ],
    backgroundLayers: [
      {
        layers: [
          {
            kind: 2, color: zeroColor, gradientRef: 1, imageRef: 0, sizeKind: 1, sizeX: len(1, 100, 0), sizeY: len(1, 50, 0),
            positionX: axis(1, 1, 0, 0, 0), positionY: axis(2, 0, 1, 5, 0), repeatX: 1, repeatY: 1, clip: 2, origin: 1, attachment: 1,
          },
        ],
      },
      {
        layers: [
          {
            kind: 1, color: col(0.2, 0.3, 0.4, 0.5), gradientRef: 0, imageRef: 0, sizeKind: 2, sizeX: zeroLen, sizeY: zeroLen,
            positionX: zeroAxis, positionY: zeroAxis, repeatX: 0, repeatY: 0, clip: 0, origin: 0, attachment: 0,
          },
        ],
      },
    ],
    gridTracks: [
      {
        axis: 1,
        tracks: [
          trk(2, 1, 100),
          trk(8, 0, 0, { countKind: 1, count: 3, tracks: [trk(1, 0, 0)] }),
          trk(9, 0, 0, { nameIds: [5, 6] }),
        ],
      },
      {
        axis: 3, tracks: [trk(1, 0, 0)], columnTracks: [trk(1, 0, 0)], rowTracks: [trk(3, 0, 0)],
        autoFlow: 1, columnStart: { kind: 4, value: 1, name: 5 }, columnEnd: { kind: 2, value: 2, name: 0 },
        rowStart: { kind: 3, value: 0, name: 6 }, rowEnd: { kind: 1, value: 3, name: 0 },
        flags: 1, autoColumns: [trk(2, 1, 10)], autoRows: [trk(9, 0, 0, { nameIds: [7] })],
      },
    ],
    animations: [
      {
        entries: [{
          entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.animation, keyframesRef: 3, propertyId: 0, duration: 1000, delay: 100,
          easingKind: 1, easingKeyword: 1, bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0,
          stepsCount: 0, stepsPosition: 0, iterationKind: SIDE_V2_ITERATION_KIND.infinite, iterationCount: 0,
          direction: SIDE_V2_ANIMATION_DIRECTION.alternate, fillMode: SIDE_V2_FILL_MODE.both,
          playState: SIDE_V2_PLAY_STATE.running, easingStops: [],
        }],
      },
      {
        entries: [
          {
            entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.transition, keyframesRef: 0, propertyId: 4, duration: 300, delay: 0,
            easingKind: 2, easingKeyword: 0, bezierX1: 0.25, bezierY1: 0.1, bezierX2: 0.25, bezierY2: 1,
            stepsCount: 0, stepsPosition: 0, iterationKind: 0, iterationCount: 0,
            direction: 2, fillMode: 3, playState: 0, easingStops: [],
          },
          {
            entryKind: 1, keyframesRef: 7, propertyId: 0, duration: 0, delay: 0, easingKind: 4, easingKeyword: 0,
            bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0, stepsCount: 0, stepsPosition: 0,
            iterationKind: 0, iterationCount: 0, direction: 0, fillMode: 0, playState: 0,
            easingStops: [0, 0, 0.5, 0.75, 1, 1],
          },
        ],
      },
    ],
    textExtras: [
      {
        hasTextStroke: true, textStrokeWidth: 2, textStrokeColor: col(0, 0, 0, 1), hasTextFillColor: true, textFillColor: col(1, 1, 1, 1),
        fontVariantNumericMask: 0, fontFamilyId: 1, fontStyle: 1, whiteSpace: 1, wordBreak: 1, overflowWrap: 1,
        flexBasisKind: 1, flexBasisValue: 10, flexBasisPxTerm: 0, borderColors: [col(1, 0, 0, 1), col(0, 1, 0, 1), col(0, 0, 1, 1), col(0.5, 0.5, 0.5, 1)],
      },
      {
        hasTextStroke: false, textStrokeWidth: 0, textStrokeColor: zeroColor, hasTextFillColor: false, textFillColor: zeroColor,
        fontVariantNumericMask: 1, fontFamilyId: 6, fontStyle: 2, whiteSpace: 3, wordBreak: 2, overflowWrap: 2,
        flexBasisKind: 3, flexBasisValue: 5, flexBasisPxTerm: 2.5, fontChainId: 3,
      },
    ],
    tableStyles: [
      { tableLayout: 1, borderCollapse: 1, borderSpacingX: len(1, 2, 0), borderSpacingY: len(1, 3, 0), borderSpacingCount: 2, captionSide: 1, emptyCells: 1 },
    ],
    images: [
      { resourceId: 2, intrinsicWidth: 100, intrinsicHeight: 50, objectFit: 1, objectPositionX: axis(1, 2, 0, 0, 0), objectPositionY: axis(2, 0, 1, 25, 0) },
    ],
  };
}

function mixedDoc() {
  return {
    tables: richTables(),
    strings: ['font/sans', 'res/hero.png', 'kf/spin', 'prop/opacity', 'line/start', '中文字体-\u{1F408}', 'emoji-\u{1F600}-end'],
    styleCount: 7,
  };
}

function fixtures() {
  const rich = mixedDoc();
  const empty = { tables: emptyTables(), strings: [], styleCount: 0 };
  const stringsOnly = { tables: emptyTables(), strings: ['alpha', 'beta', 'gamma'], styleCount: 12 };
  const multiRow = {
    tables: {
      ...emptyTables(),
      transforms: rich.tables.transforms.map((r) => ({ ...r, matrix: r.matrix.slice() })),
      animations: [
        rich.tables.animations[0],
        {
          entries: [{
            entryKind: 1, keyframesRef: 3, propertyId: 0, duration: 500, delay: 0, easingKind: 1, easingKeyword: 1,
            bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0, stepsCount: 0, stepsPosition: 0,
            iterationKind: 0, iterationCount: 0, direction: 1, fillMode: 1, playState: 1, easingStops: [],
          }],
        },
      ],
    },
    strings: ['opacity', 'transform', 'spin'],
    styleCount: 42,
  };
  const partialEmpty = {
    tables: { ...emptyTables(), shadows: rich.tables.shadows },
    strings: ['shadow'],
    styleCount: 3,
  };
  return [
    { label: 'rich nested tables and string pool', doc: rich, canonical: false },
    { label: 'rich canonical sorted rows', doc: rich, canonical: true },
    { label: 'empty tables and empty string pool', doc: empty, canonical: false },
    { label: 'strings-only pool with empty tables', doc: stringsOnly, canonical: false },
    { label: 'multi-row transforms and animations', doc: multiRow, canonical: true },
    { label: 'partial tables with empty remainder', doc: partialEmpty, canonical: false },
  ].map(({ label, doc, canonical }) => ({
    label,
    bytes: encodeUst1(doc, { canonical }),
  }));
}

function collectObjects(value, out, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return out;
  seen.add(value);
  out.push(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) collectObjects(value[i], out, seen);
  } else {
    for (const key of Object.keys(value)) collectObjects(value[key], out, seen);
  }
  return out;
}

function assertDeepFrozen(value, label) {
  const objects = collectObjects(value, []);
  assert.ok(objects.length > 0, `${label}: expected objects`);
  for (let i = 0; i < objects.length; i += 1) {
    assert.equal(Object.isFrozen(objects[i]), true, `${label}: object #${i} must be frozen`);
  }
  return objects;
}

function toArrayBuffer(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

test('M820 decodeUst1FrozenShared matches decodeUst1 deepStrictEqual for Uint8Array, ArrayBuffer, and offset views', () => {
  for (const { label, bytes } of fixtures()) {
    const expected = decodeUst1(bytes);
    const fromBytes = decodeUst1FrozenShared(bytes);
    const fromBuffer = decodeUst1FrozenShared(toArrayBuffer(bytes));
    const unaligned = new Uint8Array(bytes.length + 5);
    unaligned.set(bytes, 1);
    const fromUnaligned = decodeUst1FrozenShared(unaligned.subarray(1, 1 + bytes.length));

    assert.deepEqual(fromBytes, expected, `${label}: Uint8Array deep equality`);
    assert.deepEqual(fromBuffer, expected, `${label}: ArrayBuffer deep equality`);
    assert.deepEqual(fromUnaligned, expected, `${label}: unaligned view deep equality`);
    assert.deepEqual(decodeUst1FrozenShared(bytes), expected, `${label}: memo hit deep equality`);
    assert.equal(fromBytes, fromBuffer, `${label}: identical content from ArrayBuffer shares reference`);
  }
});

test('M820 decodeUst1FrozenShared returns the identical deeply-frozen reference on repeated decodes', () => {
  for (const { label, bytes } of fixtures()) {
    const first = decodeUst1FrozenShared(bytes);
    const second = decodeUst1FrozenShared(bytes);
    const copyBytes = bytes.slice();
    const third = decodeUst1FrozenShared(copyBytes);
    assert.equal(first, second, `${label}: consecutive calls must return === same reference`);
    assert.equal(first, third, `${label}: equal content in a fresh Uint8Array shares memo reference when byteOffset matches`);
    const objects = assertDeepFrozen(first, label);
    assert.ok(objects.length >= 5, `${label}: expected header/directory/tables/strings structure`);
  }
});

test('M820 decodeUst1 isolation contract is unchanged: independent mutable copies never alias the frozen shared template', () => {
  for (const { label, bytes } of fixtures()) {
    const shared = decodeUst1FrozenShared(bytes);
    const first = decodeUst1(bytes);
    const second = decodeUst1(bytes);
    assert.deepEqual(first, shared, `${label}: copy equals shared content`);
    assert.deepEqual(second, first, `${label}: copies equal each other`);
    assert.notEqual(first, shared, `${label}: top-level copy !== shared`);
    assert.notEqual(second, first, `${label}: two decodeUst1 results !== each other`);
    assert.notEqual(first.header, shared.header);
    assert.notEqual(first.directory, shared.directory);
    assert.notEqual(first.tables, shared.tables);
    assert.notEqual(first.strings, shared.strings);
    assert.equal(Object.isFrozen(first), false, `${label}: decodeUst1 result is mutable`);
    assert.equal(Object.isFrozen(first.tables), false, `${label}: decodeUst1 tables are mutable`);
    assert.equal(Object.isFrozen(first.strings), false, `${label}: decodeUst1 strings are mutable`);
  }
});

test('M820 mutating a decodeUst1 result never leaks into decodeUst1FrozenShared or later decodeUst1 results', () => {
  for (const { label, bytes } of fixtures()) {
    const baseline = decodeUst1FrozenShared(bytes);
    const snapshot = structuredClone(baseline);
    const dirty = decodeUst1(bytes);
    dirty.styleCount = 99999;
    dirty.header.magic = 0xdeadbeef;
    dirty.directory[0].kind = 777;
    dirty.strings.push('MUTATED', 'EXTRA');
    if (dirty.strings.length > 1) dirty.strings[1] = 'replaced';
    dirty.tables.shadows.push({ bogus: true });
    if (dirty.tables.transforms.length > 0) {
      dirty.tables.transforms[0].matrix[0] = 42;
      dirty.tables.transforms[0].matrix.reverse();
      dirty.tables.transforms[0].translatePercentX = -12345;
    }
    if (dirty.tables.animations.length > 0) {
      dirty.tables.animations[0].entries.length = 0;
    }
    if (dirty.tables.gridTracks.length > 0 && dirty.tables.gridTracks[0].tracks.length > 0) {
      const tracks = dirty.tables.gridTracks[0].tracks;
      tracks[0].nameIds.push(999);
      tracks.sort(() => -1);
    }

    const afterShared = decodeUst1FrozenShared(bytes);
    assert.equal(afterShared, baseline, `${label}: frozen shared reference unchanged after decodeUst1 mutation`);
    assert.deepEqual(afterShared, snapshot, `${label}: frozen shared content unchanged after decodeUst1 mutation`);
    assertDeepFrozen(afterShared, `${label} after mutation`);
    assert.deepEqual(decodeUst1(bytes), snapshot, `${label}: subsequent decodeUst1 unaffected by earlier mutation`);
    assert.deepEqual(decodeUst1Clearable(bytes), snapshot, `${label}: decodeUst1Clearable unaffected by earlier mutation`);
  }
});

test('M820 decodeUst1FrozenShared and decodeUst1 share memo content verification (in-place byte tamper and overwrite)', () => {
  const a = encodeUst1({ tables: emptyTables(), strings: [], styleCount: 1 });
  const b = encodeUst1({ tables: emptyTables(), strings: [], styleCount: 2 });
  assert.equal(a.length, b.length);

  const sharedA1 = decodeUst1FrozenShared(a);
  const sharedA2 = decodeUst1FrozenShared(a);
  assert.equal(sharedA1, sharedA2);

  a.set(b);
  const sharedB = decodeUst1FrozenShared(a);
  assert.notEqual(sharedB, sharedA1, 'in-place overwrite must not serve stale shared reference');
  assert.equal(sharedB.styleCount, 2);
  assert.equal(sharedA1.styleCount, 1, 'previously returned shared value is immutable');
  assert.equal(decodeUst1(a).styleCount, 2);

  a.set(b);
  const tamperedLast = a.length - 1;
  a[tamperedLast] ^= 0xff;
  assert.throws(() => decodeUst1FrozenShared(a), (err) => {
    assert.ok(err instanceof RangeError);
    assert.match(err.message, /^decodeUst1FrozenShared: .*checksum mismatch/);
    return true;
  });
  assert.throws(() => decodeUst1(a), /decodeUst1: .*checksum mismatch/);
});

test('M820 empty and invalid inputs throw prefixed errors consistent with decodeUst1', () => {
  for (const input of [new Uint8Array(0), new ArrayBuffer(0)]) {
    let expectedErr = null;
    try { decodeUst1(input); } catch (err) { expectedErr = err; }
    assert.ok(expectedErr instanceof RangeError);
    assert.match(expectedErr.message, /^decodeUst1: /);

    assert.throws(() => decodeUst1FrozenShared(input), (err) => {
      assert.ok(err instanceof RangeError, 'same error class as decodeUst1');
      assert.ok(err.message.startsWith('decodeUst1FrozenShared: '), `expected prefix, got ${err.message}`);
      assert.equal(
        err.message.slice('decodeUst1FrozenShared'.length),
        expectedErr.message.slice('decodeUst1'.length),
        'same underlying error message as decodeUst1',
      );
      assert.match(err.message, /empty UST1 stream/);
      return true;
    });
  }

  for (const input of [null, undefined, 'bytes', 123, new Uint16Array(4)]) {
    assert.throws(() => decodeUst1FrozenShared(input), (err) => {
      assert.ok(err instanceof TypeError);
      assert.match(err.message, /^decodeUst1FrozenShared: /);
      return true;
    });
  }

  const badMagic = new Uint8Array(64);
  assert.throws(() => decodeUst1FrozenShared(badMagic), (err) => {
    assert.ok(err instanceof RangeError);
    assert.match(err.message, /^decodeUst1FrozenShared: bad UST1 magic/);
    return true;
  });
});

test('M820 frozen shared values stay intact across memo eviction (capacity > 32 streams)', () => {
  const pinned = encodeUst1(mixedDoc(), { canonical: false });
  const first = decodeUst1FrozenShared(pinned);
  const snapshot = structuredClone(first);
  for (let i = 0; i < 48; i += 1) {
    decodeUst1FrozenShared(encodeUst1({ tables: emptyTables(), strings: [`evict-${i}`], styleCount: i + 1 }));
  }
  assertDeepFrozen(first, 'evicted shared value');
  assert.deepEqual(first, snapshot, 'evicted shared value was not mutated or invalidated');
  const redecoded = decodeUst1FrozenShared(pinned);
  assert.deepEqual(redecoded, snapshot, 're-decode after eviction is deep-equal');
});

test('M820 anim-kernel-adapter decodeOutputSideTables shares frozen decode and matches decodeUst1', () => {
  for (const { label, bytes } of fixtures()) {
    const words = new Uint32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    const direct = decodeUst1(bytes);
    const out1 = decodeOutputSideTables(words);
    const out2 = decodeOutputSideTables(words);
    assert.ok(out1 !== null);
    assert.deepEqual(out1, direct, `${label}: decodeOutputSideTables matches decodeUst1`);
    assert.equal(out1, out2, `${label}: identical output side-table words return the same frozen shared reference`);
    assert.equal(out1, decodeUst1FrozenShared(bytes), `${label}: adapter shares memo with decodeUst1FrozenShared`);
    assertDeepFrozen(out1, `${label} decodeOutputSideTables`);

    const arrayBufferOut = decodeOutputSideTables(bytes);
    assert.equal(arrayBufferOut, out1, `${label}: Uint8Array input also hits the same frozen shared entry`);
  }

  assert.equal(decodeOutputSideTables(new Uint32Array(0)), null);
  assert.throws(() => decodeOutputSideTables(new Uint32Array(16)), (err) => {
    assert.ok(err instanceof AnimKernelAdapterError);
    assert.equal(err.code, ANIM_KERNEL_ERROR.MALFORMED_OUTPUT);
    return true;
  });
});

test('M820 anim-kernel-adapter packUst1SideTables reuses frozen memo safely across encode and re-encode paths', () => {
  const doc = mixedDoc();
  const directUst1 = encodeUst1({ tables: doc.tables, strings: doc.strings, styleCount: doc.styleCount }, { canonical: false });
  const expectedWords = new Uint32Array(directUst1.buffer.slice(directUst1.byteOffset, directUst1.byteOffset + directUst1.byteLength));

  const fromDoc1 = packUst1SideTables({ tables: doc.tables, strings: doc.strings, styleCount: doc.styleCount });
  const fromDoc2 = packUst1SideTables({ tables: doc.tables, strings: doc.strings, styleCount: doc.styleCount });
  assert.deepEqual(Array.from(fromDoc1), Array.from(expectedWords));
  assert.deepEqual(Array.from(fromDoc2), Array.from(expectedWords));
  assert.notEqual(fromDoc2, fromDoc1, 'packUst1SideTables returns fresh word arrays');

  // Feeding a frozen shared decoded doc back into packUst1SideTables must succeed (no writes into frozen rows).
  const sharedDecoded = decodeUst1FrozenShared(directUst1);
  assertDeepFrozen(sharedDecoded, 'shared decoded doc');
  const repacked = packUst1SideTables(sharedDecoded);
  assert.deepEqual(Array.from(repacked), Array.from(fromDoc1));
  assert.deepEqual(decodeOutputSideTables(repacked), sharedDecoded);

  // Canonical re-encoding of the frozen shared doc must not mutate it (encodeUst1 normalizes into fresh rows).
  const canonicalFromFrozen = encodeUst1(sharedDecoded, { canonical: true });
  assert.deepEqual(encodeUst1(sharedDecoded, { canonical: true }), canonicalFromFrozen);
  assert.deepEqual(decodeUst1FrozenShared(canonicalFromFrozen), decodeUst1(canonicalFromFrozen));

  // ASV2 container path through asv2ToUst1 + packUst1SideTables.
  const asv2 = createSideTables();
  asv2.transforms = doc.tables.transforms.slice(0, 1);
  const asv2Words = packUst1SideTables(asv2);
  const expectedAsv2 = asv2ToUst1(asv2, {
    stringPools: {
      resources: new Map(), fontFamilies: new Map(),
      keyframes: new Map(), properties: new Map(),
      gridLineNames: new Map(),
    },
    styleCount: 0,
    canonical: false,
  });
  assert.deepEqual(
    Array.from(asv2Words),
    Array.from(new Uint32Array(expectedAsv2.buffer, expectedAsv2.byteOffset, expectedAsv2.byteLength / 4)),
  );

  // null input produces a valid empty UST1 document that round-trips through decodeOutputSideTables.
  const emptyWords = packUst1SideTables(null);
  const emptyDecoded = decodeOutputSideTables(emptyWords);
  assert.equal(emptyDecoded.tables.animations.length, 0);
  assert.equal(emptyDecoded.strings.length, 0);
  for (const kind of SIDE_TABLE_KIND) assert.ok(Array.isArray(emptyDecoded.tables[kind]));
  assertDeepFrozen(emptyDecoded, 'packUst1SideTables(null) decoded');
});
