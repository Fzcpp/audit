/**
 * M1085 SIDETBLFREEZEOPT: differential parity, freeze/cache contract and mutation
 * negative tests for decodeOutputSideTables in src/air-runtime/anim-kernel-adapter.mjs
 * against the fixed BASE_SHA oracle module (`git show <40-hex-sha>:...`).
 *
 * Covers:
 *   - empty words/bytes/null/undefined handling;
 *   - small (<16 KiB) and large (>16 KiB) multi-table UST1 streams (strings, transforms,
 *     shadows, gradients, clipShapes, filters, backgroundLayers, gridTracks, animations,
 *     textExtras, tableStyles, images), canonical and non-canonical;
 *   - per-frame changing sideWords (animation kernel appends new transform/shadow rows
 *     every frame so byte-identical memoization misses) and repeated identical words;
 *   - deep-freeze contract on every returned node, strict-mode mutation failures,
 *     no cross-caller mutation leakage;
 *   - bounded content cache identity: byte-exact verified hits return the identical
 *     frozen reference with 0 Object.freeze calls; same-length/different-content inputs
 *     never collide; in-place input mutation never serves stale results;
 *   - malformed large-stream errors match baseline name/code/message and are never cached;
 *   - Object.freeze spy proving per-frame changing streams perform a tiny fraction of the
 *     baseline's freezes (structural sharing reuses proven-frozen equal subtrees);
 *   - mutation negative controls: source-mutated cache/sharing variants of the adapter
 *     must fail the parity/isolation oracles, and non-frozen outputs must fail the freeze
 *     oracle (no wall-clock assertions anywhere).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as current from '../../src/air-runtime/anim-kernel-adapter.mjs';
import { decodeUst1, decodeUst1FrozenShared, encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { SIDE_V2_ANIMATION_DIRECTION, SIDE_V2_ANIMATION_ENTRY_KIND, SIDE_V2_FILL_MODE, SIDE_V2_ITERATION_KIND, SIDE_V2_PLAY_STATE, createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

const BASE_SHA = 'd502aa1cfbf4f3cce89b33993b61824aa411d7f9';
const MODULE_REL = 'src/air-runtime/anim-kernel-adapter.mjs';
const LARGE_STREAM_MIN_BYTES = 16 * 1024;

const here = dirname(fileURLToPath(import.meta.url));
const rootDir = join(here, '..', '..');
const adapterDir = join(rootDir, 'src', 'air-runtime');
const MODULE_ABS = join(rootDir, MODULE_REL);
const WASM_BYTES = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);

let tempDir = null;
let baseModulePromise = null;

function rewriteRelativeImports(source) {
  const rewritten = source.replace(
    /(from\s+['"])(\.\.?\/[^'"]+)(['"])/g,
    (_m, pre, spec, post) => `${pre}${pathToFileURL(join(adapterDir, spec)).href}${post}`,
  );
  assert.notEqual(rewritten, source, 'baseline/variant imports rewritten to absolute URLs');
  return rewritten;
}

function writeTempModule(name, source) {
  if (tempDir === null) {
    tempDir = mkdtempSync(join(tmpdir(), 'm1085-side-tables-freeze-'));
  }
  const file = join(tempDir, `${name}-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(file, source, 'utf8');
  return pathToFileURL(file).href;
}

function loadBaseline() {
  if (baseModulePromise === null) {
    assert.match(BASE_SHA, /^[0-9a-f]{40}$/, 'BASE_SHA is a fixed 40-char lowercase hex sha');
    const source = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], {
      cwd: rootDir,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.ok(source.length > 10000, 'baseline module source loaded from git');
    baseModulePromise = import(writeTempModule('baseline', rewriteRelativeImports(source)));
  }
  return baseModulePromise;
}

async function loadVariant(tag, transformFn) {
  const source = readFileSync(MODULE_ABS, 'utf8');
  assert.equal(source.includes('\r'), false, 'adapter source is LF-only');
  const next = transformFn(source);
  assert.notEqual(next, source, `variant ${tag} source mutation applied`);
  return import(writeTempModule(`variant-${tag}`, rewriteRelativeImports(next)));
}

test.after(() => {
  if (tempDir !== null) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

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

function baseRichTables() {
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


function makeTransform(offsetX = 0, originPx = 0) {
  return {
    matrix: [1, 0, 0, 1, offsetX, -offsetX],
    originX: originPx === 0 ? len(0, 0) : len(1, originPx),
    originY: len(0, 0),
    originZ: len(0, 0),
    translatePercentX: 0,
    translatePercentY: 0,
    perspective: len(0, 0),
  };
}

function makeRichTables(transformCount = 3, shadowCount = 2, salt = 0) {
  const tables = baseRichTables();
  const transforms = [];
  for (let i = 0; i < transformCount; i += 1) {
    const base = tables.transforms[i % tables.transforms.length];
    transforms.push({ ...base, matrix: [1, 0, 0, 1, Math.fround(i * 1.25 + salt), Math.fround(-(i * 1.25 + salt))], originX: { ...base.originX } });
  }
  const shadows = [];
  for (let i = 0; i < shadowCount; i += 1) {
    const base = tables.shadows[i % tables.shadows.length];
    shadows.push({ ...base, layers: base.layers.map((l, li) => ({ ...l, offsetX: l.offsetX + i + salt + li * 0.01 })) });
  }
  tables.transforms = transforms;
  tables.shadows = shadows;
  return tables;
}

function makeDocBytes({ transformCount = 3, shadowCount = 2, salt = 0, stringPrefix = 's', canonical = false } = {}) {
  const tables = makeRichTables(transformCount, shadowCount, salt);
  const strings = ['spin', 'opacity', 'transform', `${stringPrefix}-hero.png`];
  for (let i = 0; i < Math.max(4, Math.floor(transformCount / 4)); i += 1) {
    strings.push(`${stringPrefix}-class-${i}-padding-margin-color`);
  }
  return encodeUst1({ tables, strings, styleCount: transformCount + 2 }, { canonical });
}

function wordsFromBytes(bytes) {
  const out = new Uint32Array(bytes.byteLength >>> 2);
  new Uint8Array(out.buffer).set(bytes);
  return out;
}

function bytesFromWords(words) {
  return new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
}

function collectGraphNodes(root) {
  const seen = new Set();
  const stack = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (value === null || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) stack.push(value[i]);
    } else {
      for (const key of Object.keys(value)) stack.push(value[key]);
    }
  }
  return seen;
}

function assertDeepFrozen(value, label = 'doc') {
  const nodes = collectGraphNodes(value);
  for (const node of nodes) {
    assert.equal(Object.isFrozen(node), true, `${label}: every reachable object/array must be frozen`);
  }
  return nodes.size;
}

function assertPlainPrototypes(value) {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    assert.equal(Object.getPrototypeOf(value), Array.prototype);
  } else {
    assert.equal(Object.getPrototypeOf(value), Object.prototype);
  }
  for (const key of Object.keys(value)) assertPlainPrototypes(value[key]);
}

function withFreezeSpy(run) {
  const original = Object.freeze;
  let calls = 0;
  Object.freeze = function countingFreeze(value) {
    calls += 1;
    return original.call(Object, value);
  };
  try {
    const result = run(() => calls);
    return { result, getCalls: () => calls };
  } finally {
    Object.freeze = original;
  }
}

function captureError(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}

test('M1085 adapter source hygiene, exports surface and fn.length unchanged vs fixed BASE_SHA', async () => {
  const base = await loadBaseline();
  const source = readFileSync(MODULE_ABS, 'utf8');
  assert.equal(source.includes('\r'), false, 'CR-free LF source');
  assert.equal(/\bfrom\s+['"]node:/.test(source), false, 'no node: imports in adapter');
  assert.equal(/\brequire\s*\(/.test(source), false, 'no CommonJS require');

  const curKeys = Object.keys(current).sort();
  const baseKeys = Object.keys(base).sort();
  assert.deepStrictEqual(curKeys, baseKeys, 'named export surface unchanged');
  for (const key of curKeys) {
    if (typeof current[key] === 'function') {
      assert.equal(current[key].length, base[key].length, `fn.length unchanged for ${key}`);
    }
  }
});

test('M1085 empty/null inputs and small (<16KiB) streams match fixed BASE_SHA and keep frozen shared contract', async () => {
  const base = await loadBaseline();
  assert.equal(current.decodeOutputSideTables(null), null);
  assert.equal(current.decodeOutputSideTables(undefined), null);
  assert.equal(current.decodeOutputSideTables(new Uint32Array(0)), null);
  assert.equal(current.decodeOutputSideTables(new Uint8Array(0)), null);

  for (const canonical of [false, true]) {
    const bytes = makeDocBytes({ transformCount: 8, shadowCount: 3, salt: canonical ? 5 : 0, stringPrefix: canonical ? 'canon' : 'plain', canonical });
    assert.ok(bytes.byteLength < LARGE_STREAM_MIN_BYTES, `small fixture below threshold (${bytes.byteLength}B)`);
    const words = wordsFromBytes(bytes);

    const b1 = base.decodeOutputSideTables(words);
    const c1 = current.decodeOutputSideTables(words);
    const c2 = current.decodeOutputSideTables(words.slice());
    assert.deepStrictEqual(c1, b1, 'deepStrictEqual baseline');
    assert.deepStrictEqual(c1, decodeUst1(bytes), 'deepStrictEqual decodeUst1');
    assertDeepFrozen(c1, 'small');
    assertPlainPrototypes(c1);
    assert.equal(c1, c2, 'repeated equal small words share reference');
    assert.equal(c1, decodeUst1FrozenShared(bytes), 'small streams keep exact decodeUst1FrozenShared reference');
    assert.equal(current.decodeOutputSideTables(bytes), c1, 'Uint8Array input shares same reference as words');
  }
});

test('M1085 large (>16KiB) multi-table streams match BASE_SHA, are deeply frozen and memoize byte-identical repeats', async () => {
  const base = await loadBaseline();
  const fixtures = [
    { label: 'non-canonical 240 transforms + strings + images', bytes: makeDocBytes({ transformCount: 240, shadowCount: 40, salt: 3, stringPrefix: 'alpha', canonical: false }) },
    { label: 'canonical 210 transforms + strings', bytes: makeDocBytes({ transformCount: 210, shadowCount: 25, salt: 17, stringPrefix: 'beta', canonical: true }) },
  ];

  for (const { label, bytes } of fixtures) {
    assert.ok(bytes.byteLength > LARGE_STREAM_MIN_BYTES, `${label} above threshold: ${bytes.byteLength}B`);
    const expected = base.decodeOutputSideTables(wordsFromBytes(bytes));
    assertDeepFrozen(expected, 'baseline');

    const words = wordsFromBytes(bytes);
    const first = current.decodeOutputSideTables(words);
    assert.deepStrictEqual(first, expected, `${label}: deepStrictEqual baseline`);
    assertDeepFrozen(first, label);
    assertPlainPrototypes(first);

    const spyResult = withFreezeSpy(() => {
      for (let i = 0; i < 50; i += 1) {
        const input = i % 2 === 0 ? words : words.slice();
        const out = current.decodeOutputSideTables(input);
        assert.equal(out, first, `${label}: repeat ${i} returns identical frozen reference`);
      }
      return true;
    });
    assert.equal(spyResult.getCalls(), 0, `${label}: 50 cache hits perform zero Object.freeze calls`);

    // Uint8Array, odd-offset Uint8Array, DataView, ArrayBuffer all hit the same content entry.
    assert.equal(current.decodeOutputSideTables(bytes), first);
    const padded = new Uint8Array(bytes.byteLength + 9).fill(0x5a);
    padded.set(bytes, 5);
    assert.equal(current.decodeOutputSideTables(new Uint8Array(padded.buffer, 5, bytes.byteLength)), first);
    assert.equal(current.decodeOutputSideTables(new DataView(padded.buffer, 5, bytes.byteLength)), first);
    assert.equal(current.decodeOutputSideTables(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)), first);
  }
});

test('M1085 per-frame changing large streams never cross-contaminate, including same-length and hash-adjacent frames', async () => {
  const base = await loadBaseline();
  const frameWords = [];
  for (let f = 0; f < 24; f += 1) {
    const bytes = makeDocBytes({ transformCount: 200, shadowCount: 30, salt: f * 0.37 + 1, stringPrefix: `frame-${f}` });
    frameWords.push(wordsFromBytes(bytes));
  }

  // Same-length pair differing only in one tail string content word.
  const aBytes = makeDocBytes({ transformCount: 180, shadowCount: 20, salt: 42, stringPrefix: 'stream-A-same-len' });
  const bBytes = makeDocBytes({ transformCount: 180, shadowCount: 20, salt: 42, stringPrefix: 'stream-B-same-len' });
  assert.equal(aBytes.byteLength, bBytes.byteLength, 'A and B have identical byte length');
  assert.ok(aBytes.byteLength > LARGE_STREAM_MIN_BYTES);
  const wordsA = wordsFromBytes(aBytes);
  const wordsB = wordsFromBytes(bBytes);

  const expA = base.decodeOutputSideTables(wordsA);
  const expB = base.decodeOutputSideTables(wordsB);
  assert.notDeepStrictEqual(expA, expB);

  const outA1 = current.decodeOutputSideTables(wordsA);
  const outB1 = current.decodeOutputSideTables(wordsB);
  assert.notEqual(outA1, outB1, 'distinct content never shares cached document');
  for (let round = 0; round < 12; round += 1) {
    assert.equal(current.decodeOutputSideTables(wordsA.slice()), outA1, 'A still resolves to A after B insertion');
    assert.equal(current.decodeOutputSideTables(wordsB.slice()), outB1, 'B still resolves to B after A insertion');
    assert.deepStrictEqual(current.decodeOutputSideTables(wordsA), expA);
    assert.deepStrictEqual(current.decodeOutputSideTables(wordsB), expB);
  }

  for (let round = 0; round < 3; round += 1) {
    for (let f = 0; f < frameWords.length; f += 1) {
      const out = current.decodeOutputSideTables(frameWords[f].slice());
      assertDeepFrozen(out, `changing frame ${f}`);
      const expectedTail = base.decodeOutputSideTables(frameWords[f]).tables.transforms.at(-1);
      assert.deepStrictEqual(out.tables.transforms.at(-1), expectedTail, `frame ${f} tail transform matches baseline`);
      assert.deepStrictEqual(out.strings, base.decodeOutputSideTables(frameWords[f]).strings, `frame ${f} strings match baseline`);
      if (round === 0 && f % 6 === 0) assert.deepStrictEqual(out, base.decodeOutputSideTables(frameWords[f]));
    }
  }

  // In-place mutation of the caller's buffer must not corrupt cached snapshots.
  const mutable = wordsA.slice();
  const beforeMut = current.decodeOutputSideTables(mutable);
  mutable.set(wordsB);
  const afterMut = current.decodeOutputSideTables(mutable);
  assert.notEqual(afterMut, beforeMut, 'in-place content change misses previous entry');
  assert.deepStrictEqual(afterMut, expB);
  assert.deepStrictEqual(beforeMut, expA, 'previously returned frozen doc unchanged');
  mutable.set(wordsA);
  assert.equal(current.decodeOutputSideTables(mutable), outA1, 'restoring original bytes hits original cached entry');

  // Callers cannot mutate shared frozen results.
  assert.throws(() => { outA1.tables.transforms[0].matrix[0] = 999; }, TypeError);
  assert.throws(() => { outA1.strings.push('mutated'); }, TypeError);
  assert.throws(() => { outA1.styleCount = -1; }, TypeError);
  assert.deepStrictEqual(current.decodeOutputSideTables(wordsA), expA);
});

test('M1085 malformed large and small streams match baseline error contract and are never cached', async () => {
  const base = await loadBaseline();
  const baseBytes = makeDocBytes({ transformCount: 200, shadowCount: 30, stringPrefix: 'errcase' });
  assert.ok(baseBytes.byteLength > LARGE_STREAM_MIN_BYTES);

  const badMagic = wordsFromBytes(baseBytes);
  badMagic[0] = 0x12345678;

  const badVersion = wordsFromBytes(baseBytes);
  badVersion[1] = 99;

  const badChecksum = wordsFromBytes(baseBytes);
  badChecksum[badChecksum.length - 1] ^= 0x100;

  const wrongTotalWords = wordsFromBytes(baseBytes);
  wrongTotalWords[5] += 4;

  const appendedTrailing = new Uint32Array(wordsFromBytes(baseBytes).length + 2);
  appendedTrailing.set(wordsFromBytes(baseBytes), 0);

  const truncHeader = new Uint32Array(16);
  const oneWord = new Uint32Array([0x31545355]);
  const shortNonEmpty = new Uint32Array([0x31545355, 1]);

  const largeBad = [badMagic, badVersion, badChecksum, wrongTotalWords, appendedTrailing, truncHeader, oneWord, shortNonEmpty];
  for (const words of largeBad) {
    for (const input of [words, bytesFromWords(words)]) {
      const eBase1 = captureError(() => base.decodeOutputSideTables(input));
      const eCur1 = captureError(() => current.decodeOutputSideTables(input));
      const eBase2 = captureError(() => base.decodeOutputSideTables(input));
      const eCur2 = captureError(() => current.decodeOutputSideTables(input));
      for (const err of [eBase1, eCur1, eBase2, eCur2]) assert.ok(err !== null, 'malformed stream throws');
      assert.equal(eCur1.code, current.ANIM_KERNEL_ERROR.MALFORMED_OUTPUT);
      assert.equal(eCur1.code, eBase1.code);
      assert.equal(eCur1.name, eBase1.name);
      assert.equal(eCur1.message, eBase1.message, `exact message parity: ${eBase1.message}`);
      assert.equal(eCur2.message, eBase2.message, 'repeated failures never memoized');
    }
  }

  // Small malformed inputs also keep exact message parity.
  const smallBytes = makeDocBytes({ transformCount: 4, stringPrefix: 'sm-err' });
  const smallBad = wordsFromBytes(smallBytes);
  smallBad[0] ^= 0xff;
  const sBase = captureError(() => base.decodeOutputSideTables(smallBad));
  const sCur = captureError(() => current.decodeOutputSideTables(smallBad));
  assert.ok(sBase && sCur);
  assert.equal(sCur.code, sBase.code);
  assert.equal(sCur.message, sBase.message);

  // Reusing the same buffer from bad -> good -> bad must never poison good entries.
  const reusable = new Uint32Array(badChecksum);
  assert.throws(() => current.decodeOutputSideTables(reusable));
  reusable.set(wordsFromBytes(baseBytes));
  const good = current.decodeOutputSideTables(reusable);
  assert.deepStrictEqual(good, base.decodeOutputSideTables(wordsFromBytes(baseBytes)));
  assertDeepFrozen(good);
  reusable.set(badChecksum);
  assert.throws(() => current.decodeOutputSideTables(reusable));

  for (const badType of [123, 'ust1', { words: 1 }]) {
    const eb = captureError(() => base.decodeOutputSideTables(badType));
    const ec = captureError(() => current.decodeOutputSideTables(badType));
    assert.ok(eb && ec);
    assert.equal(ec.name, eb.name);
    assert.equal(ec.code, eb.code);
    assert.equal(ec.message, eb.message);
  }
});

test('M1085 bounded large-stream cache survives >64 distinct streams and eviction preserves frozen values', async () => {
  const base = await loadBaseline();
  const variants = [];
  const expected = [];
  for (let i = 0; i < 72; i += 1) {
    const bytes = makeDocBytes({ transformCount: 180 + (i % 3), shadowCount: 10, salt: i * 1.7, stringPrefix: `lru-${i}` });
    variants.push(wordsFromBytes(bytes));
    expected.push(base.decodeOutputSideTables(variants[i]));
  }
  const firstDoc = current.decodeOutputSideTables(variants[0]);
  const firstSnapshot = JSON.stringify(firstDoc);
  for (let i = 0; i < variants.length; i += 1) {
    const out = current.decodeOutputSideTables(variants[i]);
    assertDeepFrozen(out, `lru stream ${i}`);
    assert.deepStrictEqual(out.tables.transforms.at(-1), expected[i].tables.transforms.at(-1));
    assert.deepStrictEqual(out.strings, expected[i].strings);
  }
  assert.equal(JSON.stringify(firstDoc), firstSnapshot, 'evicted earlier result never mutated by later inserts');
  assertDeepFrozen(firstDoc, 'evicted earlier result');
  // Hot tail streams still return cached reference or re-decode to identical value.
  for (let i = variants.length - 5; i < variants.length; i += 1) {
    assert.deepStrictEqual(current.decodeOutputSideTables(variants[i]), expected[i]);
  }
});

test('M1085 Object.freeze spy: repeated identical streams freeze 0 times after first decode', () => {
  const bytes = makeDocBytes({ transformCount: 260, shadowCount: 30, stringPrefix: 'spy-repeat' });
  const words = wordsFromBytes(bytes);
  const cold = withFreezeSpy(() => current.decodeOutputSideTables(words));
  assert.ok(cold.getCalls() > 0, 'cold large decode freezes newly created graph nodes');
  assertDeepFrozen(cold.result, 'cold result');

  const warm = withFreezeSpy(() => {
    for (let i = 0; i < 100; i += 1) {
      const doc = current.decodeOutputSideTables(words.slice());
      assert.equal(doc, cold.result, `warm hit ${i} returns identical reference`);
    }
  });
  assert.equal(warm.getCalls(), 0, '100 warm cache hits perform 0 Object.freeze calls');
});

test('M1085 Object.freeze spy: per-frame changing streams cut freeze storm via structural sharing', async () => {
  // Mimic the real animation kernel: a static base table (220 transforms, stable strings)
  // with one newly sampled transform appended per frame, so only the tail changes.
  const makeAppendedFrame = (f, saltBase = 0) => {
    const tables = makeRichTables(260, 25, 0);
    tables.transforms.push(makeTransform(9000 + saltBase + f * 3.77, f % 5));
    const strings = ['spin', 'opacity', 'transform', `appended-pool-${saltBase}.png`];
    for (let i = 0; i < 50; i += 1) strings.push(`stable-class-token-${i}`);
    return encodeUst1({ tables, strings, styleCount: 222 + f }, { canonical: false });
  };

  const frames = [];
  for (let f = 0; f < 24; f += 1) {
    const bytes = makeAppendedFrame(f, 0);
    assert.ok(bytes.byteLength > LARGE_STREAM_MIN_BYTES);
    frames.push(wordsFromBytes(bytes));
  }
  const approxFullGraphNodes = collectGraphNodes(decodeUst1(makeAppendedFrame(0, 0), { uncached: true })).size;
  assert.ok(approxFullGraphNodes > 1500, `fixture has rich nested graph (${approxFullGraphNodes} nodes)`);

  // Fresh baseline module whose decodeUst1FrozenShared memo is cold for these frames.
  const baseSrc = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], {
    cwd: rootDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  const coldBase = await import(writeTempModule('cold-base', rewriteRelativeImports(baseSrc)));
  const coldBasePass = withFreezeSpy(() => frames.map((w) => coldBase.decodeOutputSideTables(w)));
  for (const doc of coldBasePass.result) assertDeepFrozen(doc, 'cold baseline');

  const curPass = withFreezeSpy(() => frames.map((w) => current.decodeOutputSideTables(w.slice())));
  for (const doc of curPass.result) assertDeepFrozen(doc, 'current appended frame');
  for (let i = 0; i < frames.length; i += 1) assert.deepStrictEqual(curPass.result[i], coldBasePass.result[i]);

  assert.ok(
    curPass.getCalls() * 10 < coldBasePass.getCalls(),
    `appended-row frames cut Object.freeze calls by >10x (${curPass.getCalls()} vs baseline ${coldBasePass.getCalls()})`,
  );
});

test('M1085 real wasm animation frames: parity with BASE_SHA and frozen graph with sharply fewer freezes', async () => {
  const base = await loadBaseline();
  const tables = makeRichTables(300, 120, 0);
  tables.animations = [{
    entries: [{
      entryKind: 1, keyframesRef: 1, propertyId: 0, duration: 1000, delay: 0, easingKind: 1, easingKeyword: 1,
      bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0, stepsCount: 0, stepsPosition: 0,
      iterationKind: 1, iterationCount: 10, direction: 1, fillMode: 1, playState: 1, easingStops: [],
    }],
  }];
  const strings = ['spin'];
  for (let i = 0; i < 200; i += 1) strings.push(`asset-pool-string-${i}`);
  const ust1Words = current.packUst1SideTables({ tables, strings, styleCount: 0 });

  const curAdapter = current.createAnimKernelAdapter({ wasmBytes: WASM_BYTES });
  const baseAdapter = base.createAnimKernelAdapter({ wasmBytes: WASM_BYTES });
  const curSession = curAdapter.createSession();
  const baseSession = baseAdapter.createSession();
  try {
    const keyframes = {
      keyframes: [{
        name: 'spin',
        frames: [
          { offset: 0, timingFunction: 'linear', declarations: { transform: 'translateX(0px) scale(1.001)' } },
          { offset: 0.5, timingFunction: 'linear', declarations: { transform: 'translateX(137px) scale(1.43)' } },
          { offset: 1, timingFunction: 'linear', declarations: { transform: 'translateX(280px) scale(2)' } },
        ],
      }],
    };
    curSession.setSideTables(ust1Words);
    baseSession.setSideTables(ust1Words);
    curSession.setKeyframes(keyframes);
    baseSession.setKeyframes(keyframes);

    const f32 = new Float32Array(1);
    const u32 = new Uint32Array(f32.buffer);
    f32[0] = 1;
    const oneF32 = u32[0] >>> 0;
    const row = new Uint32Array(128);
    row[0] = 3; row[1] = 1; row[116] = 1; row[83] = 1; row[84] = oneF32; row[92] = oneF32;

    const wordsList = [];
    for (let f = 0; f < 32; f += 1) {
      const input = { timeMs: f * 6.73, styleRows: [row], nodeRows: [{ nodeId: 1, styleRow: 0, pseudo: 0 }], flags: 0xb, skipSideTablesDecode: true };
      const cRes = curSession.sample(input);
      const bRes = baseSession.sample(input);
      assert.deepStrictEqual(cRes.rows, bRes.rows, `frame ${f} rows identical`);
      assert.deepStrictEqual(cRes.sideTablesWords, bRes.sideTablesWords, `frame ${f} sideTablesWords identical`);
      if (cRes.sideTablesWords.length > 0) wordsList.push(cRes.sideTablesWords.slice());
    }
    assert.ok(wordsList.length >= 24, `kernel produced non-empty side tables (${wordsList.length})`);
    assert.ok(
      new Uint8Array(wordsList[0].buffer, wordsList[0].byteOffset, wordsList[0].byteLength).byteLength > LARGE_STREAM_MIN_BYTES,
      'real kernel output side tables exceed large threshold',
    );

    const basePass = withFreezeSpy(() => wordsList.map((w) => base.decodeOutputSideTables(w)));
    const curPass = withFreezeSpy(() => wordsList.map((w) => current.decodeOutputSideTables(w)));

    for (let i = 0; i < wordsList.length; i += 1) {
      assert.deepStrictEqual(curPass.result[i], basePass.result[i], `frame ${i} decodeOutputSideTables deepStrictEqual baseline`);
      assertDeepFrozen(curPass.result[i], `kernel frame ${i}`);
    }
    assert.ok(
      curPass.getCalls() * 4 < basePass.getCalls(),
      `real kernel frames Object.freeze calls cut sharply (${curPass.getCalls()} vs baseline ${basePass.getCalls()})`,
    );
  } finally {
    curSession.dispose();
    baseSession.dispose();
  }
});

test('M1085 mutation negative controls: broken cache key or broken subtree equality fail parity/isolation oracles', async () => {
  const aBytes = makeDocBytes({ transformCount: 190, shadowCount: 20, salt: 77, stringPrefix: 'mut-target-A' });
  const bBytes = makeDocBytes({ transformCount: 190, shadowCount: 20, salt: 88, stringPrefix: 'mut-target-B' });
  assert.equal(aBytes.byteLength, bBytes.byteLength, 'same-length fixtures');
  const wordsA = wordsFromBytes(aBytes);
  const wordsB = wordsFromBytes(bBytes);
  const expectedA = current.decodeOutputSideTables(wordsA.slice());
  const expectedB = current.decodeOutputSideTables(wordsB.slice());
  assert.notDeepStrictEqual(expectedA, expectedB);

  // Negative control 1: source-mutated large cache dropping hash+byte equality checks.
  const noKeyCompare = await loadVariant('no-key-compare', (src) => {
    const target = 'if (entry.hash === hash && entry.byteLength === byteLength && ust1BytesEqualExact(entry.bytes, bytes)) {';
    assert.ok(src.includes(target), 'target cache key comparison line exists');
    return src.replace(target, 'if (i === 0) {').replace(
      'const bucket = outputSideTablesLargeCache.get(mapKey);',
      'const bucket = outputSideTablesLargeCache.values().next().value || undefined;',
    );
  });
  const badA = noKeyCompare.decodeOutputSideTables(wordsA.slice());
  const badB = noKeyCompare.decodeOutputSideTables(wordsB.slice());
  assert.equal(badA, badB, 'mutated cache wrongly serves identical reference for different inputs');
  assert.throws(
    () => assert.deepStrictEqual(badB, expectedB),
    'mutation oracle catches stale cache hit serving A for B',
  );
  assert.notEqual(badA, expectedB);

  // Negative control 2: source-mutated subtree sharing ignoring leaf values.
  const weakTreeEqual = await loadVariant('weak-tree-equal', (src) => {
    const target = 'if (!OWN.call(b, key) || !ust1TreeEqual(a[key], b[key])) return false;';
    assert.ok(src.includes(target), 'target subtree equality line exists');
    return src.replace(target, 'if (!OWN.call(b, key)) return false;');
  });
  weakTreeEqual.decodeOutputSideTables(wordsA.slice());
  const wB = weakTreeEqual.decodeOutputSideTables(wordsB.slice());
  assert.throws(
    () => assert.deepStrictEqual(wB, expectedB),
    'mutation oracle catches wrong value sharing from stale template',
  );

  // Negative control 3: non-frozen return breaks frozen-contract assertion.
  const unsharedMut = decodeUst1(bBytes, { uncached: true });
  assert.throws(
    () => assertDeepFrozen(unsharedMut, 'unfrozen mutation negative'),
    'freeze oracle rejects unfrozen decodeUst1 output',
  );
  assert.throws(() => {
    expectedA.tables.transforms[0].matrix[0] = 123;
  }, TypeError, 'actual decodeOutputSideTables output rejects mutation');
});
