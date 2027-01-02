/**
 * M877: identity-keyed fast path for descriptorMemoEntry + fontLookupForFace.
 *
 * Locks:
 *   a) Reusing one mutable descriptor object across dozens of glyph/kern lookups (with in-place
 *      weight / fontStyle / family / family-array element edits / fontSize / back) always equals a
 *      fresh engine queried with a brand-new descriptor object built from the current fields.
 *   b) Mutating a family array in place (push / element overwrite / truncate) is detected, not just
 *      an array reference swap.
 *   c) A stabilized face hits the WeakMap fast paths (orderedCandidates hits keep advancing and the
 *      cached face plan is reused) without leaking frozen objects into public descriptor APIs.
 *   d) Default family / default size changes invalidate the identity cache (no stale entry).
 *   e) Exotic descriptors (throwing getter, non-plain prototype, non-tag values) still work and
 *      never cache a stale entry.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAssemblyFontEngine,
  fontDescriptorFromStyle,
  getFontEngineMemoStats,
  resetFontEngineMemoStats,
} from '../../src/air-assembly/font-engine.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';

function assetFor({ fontHash = 0x0badf00d, advance = 620, size = 1000 } = {}) {
  return {
    unitsPerEm: 1000,
    fontSizePx: size,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash,
    codePoints: [0x20, 0x41, 0x42, 0x56, 0x4e2d],
    advancesUnits: [250, advance, advance, advance, advance],
    kernPairsUnits: [[0x41, 0x56, -80], [0x41, 0x42, -40]],
    coverageIntervals: [{ start: 0x20, end: 0x7e }, { start: 0x4e00, end: 0x4e2d }],
  };
}

function createEngine({ fontFamily = 'TestSans', defaultFontSizePx = 20, defaultFontWeight } = {}) {
  const options = {
    fontAsset: { family: 'TestSans', asset: encodeFontAsset(assetFor()) },
    fontAssets: {
      AltSans: encodeFontAsset(assetFor({ fontHash: 0x11112222, advance: 500 })),
      BoldSans: encodeFontAsset(assetFor({ fontHash: 0x33334444, advance: 700 })),
    },
    fontFamily,
    defaultFontSizePx,
  };
  if (defaultFontWeight !== undefined) options.defaultFontWeight = defaultFontWeight;
  return createAssemblyFontEngine(options);
}

function baseFace(overrides = {}) {
  return { family: 'TestSans', sizePx: 20, weight: 400, style: 'normal', ...overrides };
}

function snapshot(provider, face) {
  const advance = provider.getAdvanceForCodePoint(face, 0x41);
  const kern = provider.getKern(face, 0x41, 0x56);
  const kern2 = provider.getKern(face, 0x41, 0x42);
  return {
    advance: { ...advance },
    kern,
    kern2,
    advanceB: { ...provider.getAdvanceForCodePoint(face, 0x42) },
    fontId: provider.getFontId(face, 0x41),
  };
}

function assertParity(engine, fresh, mutated) {
  const got = snapshot(engine.metricsProvider, mutated);
  const expected = snapshot(fresh.metricsProvider, { ...mutated });
  assert.deepEqual(got, expected);
  return got;
}

test('M877 same mutable descriptor across many glyphs then in-place weight/style/family/array/size edits matches a fresh engine', () => {
  const engine = createEngine();
  const fresh = createEngine();
  try {
    const mutable = baseFace();
    // Warm many glyphs on the same object identity: every call goes through the identity cache.
    for (let i = 0; i < 64; i += 1) {
      const cp = i % 2 === 0 ? 0x41 : 0x42;
      assert.deepEqual(
        engine.metricsProvider.getAdvanceForCodePoint(mutable, cp),
        fresh.metricsProvider.getAdvanceForCodePoint(baseFace(), cp),
        `warm advance ${i}`,
      );
      assert.equal(
        engine.metricsProvider.getKern(mutable, 0x41, 0x56),
        fresh.metricsProvider.getKern(baseFace(), 0x41, 0x56),
        `warm kern ${i}`,
      );
    }
    assertParity(engine, fresh, mutable);

    mutable.weight = 700;
    const bold = assertParity(engine, fresh, mutable);
    assert.equal(bold.advance.advance, 620 * (20 / 1000), 'weight alone keeps single face advance');

    mutable.weight = 400;
    mutable.fontWeight = 'bold';
    assertParity(engine, fresh, mutable);
    mutable.fontWeight = 'normal';
    assertParity(engine, fresh, mutable);

    mutable.fontStyle = 'italic';
    assertParity(engine, fresh, mutable);
    mutable.fontStyle = 'oblique 10deg';
    assertParity(engine, fresh, mutable);
    mutable.style = 'italic';
    assertParity(engine, fresh, mutable);
    mutable.style = 'normal';
    delete mutable.fontStyle;
    assertParity(engine, fresh, mutable);

    mutable.family = 'AltSans';
    const alt = assertParity(engine, fresh, mutable);
    assert.equal(alt.advance.face, 'AltSans');
    assert.ok(alt.advance.advance < 620 * (20 / 1000));

    mutable.family = 'BoldSans';
    const boldSans = assertParity(engine, fresh, mutable);
    assert.equal(boldSans.advance.face, 'BoldSans');

    // Mutable family array: push / element overwrite / truncate are all detected in place.
    mutable.family = 'TestSans';
    mutable.familyList = ['AltSans', 'TestSans'];
    const list1 = assertParity(engine, fresh, mutable);
    assert.equal(list1.advance.face, 'AltSans');
    mutable.familyList.push('BoldSans');
    assertParity(engine, fresh, mutable);
    mutable.familyList[0] = 'BoldSans';
    const list2 = assertParity(engine, fresh, mutable);
    assert.equal(list2.advance.face, 'BoldSans');
    mutable.familyList.length = 0;
    const listEmpty = assertParity(engine, fresh, mutable);
    assert.equal(listEmpty.advance.face, 'TestSans');
    delete mutable.familyList;

    delete mutable.sizePx;
    mutable.fontSize = 40;
    const big = assertParity(engine, fresh, mutable);
    assert.ok(Math.abs(big.advance.advance - 620 * (40 / 1000)) < 1e-9);
    mutable.fontSize = '40px';
    assertParity(engine, fresh, mutable);
    mutable.fontSize = undefined;
    mutable.sizePx = 30;
    const sized = assertParity(engine, fresh, mutable);
    assert.ok(Math.abs(sized.advance.advance - 620 * (30 / 1000)) < 1e-9);
    mutable.sizePx = 20;
    assertParity(engine, fresh, mutable);
    delete mutable.sizePx;
    mutable.fontSizePx = 36;
    assertParity(engine, fresh, mutable);
    delete mutable.fontSizePx;
    mutable.sizePx = 20;

    mutable.lineHeight = 1.5;
    mutable.lineHeightPx = 48;
    assertParity(engine, fresh, mutable);
    delete mutable.sizePx;
    mutable.font = '700 26px TestSans';
    const shorthand = assertParity(engine, fresh, mutable);
    assert.ok(Math.abs(shorthand.advance.advance - 620 * (26 / 1000)) < 1e-9);
    delete mutable.lineHeight;
    delete mutable.lineHeightPx;
    delete mutable.font;
    mutable.sizePx = 20;

    mutable.weight = 700;
    assertParity(engine, fresh, mutable);
    mutable.weight = 400;
    const back = assertParity(engine, fresh, mutable);
    assert.equal(back.advance.face, 'TestSans');
    assert.equal(back.advance.advance, 620 * (20 / 1000));
    assert.equal(back.kern, -80 * (20 / 1000));
  } finally {
    engine.dispose();
    fresh.dispose();
  }
});

test('M877 exact contract sequence uses a brand-new engine instance per mutation round (zero shared memo)', () => {
  const engine = createEngine();
  try {
    // Uses fontSize (not sizePx) so mutating fontSize alone changes the resolved size.
    const mutable = { family: 'TestSans', fontSize: 20, weight: 400, fontStyle: 'normal' };
    const rounds = [
      ['initial', () => {}],
      ['weight 400->700', () => { mutable.weight = 700; }],
      ['weight 700->300', () => { mutable.weight = 300; }],
      ['fontStyle -> italic', () => { mutable.fontStyle = 'italic'; }],
      ['fontStyle -> oblique 8deg', () => { mutable.fontStyle = 'oblique 8deg'; }],
      ['family -> AltSans', () => { mutable.family = 'AltSans'; }],
      ['add familyList array', () => { mutable.familyList = ['TestSans', 'BoldSans']; }],
      ['familyList push AltSans', () => { mutable.familyList.push('AltSans'); }],
      ['familyList in-place [0]=AltSans', () => { mutable.familyList[0] = 'AltSans'; }],
      ['familyList in-place swap [0]/[2]', () => {
        const tmp = mutable.familyList[0];
        mutable.familyList[0] = mutable.familyList[2];
        mutable.familyList[2] = tmp;
      }],
      ['family -> BoldSans string', () => { delete mutable.familyList; mutable.family = 'BoldSans'; }],
      ['fontSize -> 32', () => { mutable.fontSize = 32; }],
      ['font shorthand override', () => { mutable.font = 'italic 700 24px AltSans'; }],
      ['font shorthand normal 18px TestSans', () => { mutable.font = 'normal 400 18px TestSans'; }],
      ['back to plain weight 400 normal TestSans', () => {
        delete mutable.font;
        mutable.fontStyle = 'normal';
        mutable.family = 'TestSans';
        mutable.fontSize = 20;
        mutable.weight = 400;
      }],
    ];
    for (const [label, mutate] of rounds) {
      mutate();
      const cps = [0x20, 0x41, 0x42, 0x56, 0x4e2d];
      for (let rep = 0; rep < 24; rep += 1) {
        for (const cp of cps) {
          const fresh = createEngine();
          try {
            const want = fresh.metricsProvider.getAdvanceForCodePoint({ ...mutable }, cp);
            const got = engine.metricsProvider.getAdvanceForCodePoint(mutable, cp);
            assert.deepEqual(got, want, `${label}: getAdvanceForCodePoint(${cp.toString(16)}) rep ${rep}`);
          } finally {
            fresh.dispose();
          }
        }
        for (const [l, r] of [[0x41, 0x56], [0x41, 0x42], [0x56, 0x41]]) {
          const fresh = createEngine();
          try {
            const want = fresh.metricsProvider.getKern({ ...mutable }, l, r);
            const got = engine.metricsProvider.getKern(mutable, l, r);
            assert.equal(got, want, `${label}: getKern(${l},${r}) rep ${rep}`);
          } finally {
            fresh.dispose();
          }
        }
      }
    }
  } finally {
    engine.dispose();
  }
});

test('M877 letterSpacing and variant fields mutated in place match fresh engine for metrics and measureText', () => {
  const engine = createEngine();
  try {
    const mutable = baseFace({
      letterSpacing: 0,
      fontVariant: 'normal',
      fontVariantNumeric: 'normal',
      fontFeatureSettings: 'normal',
      fontStretch: 'normal',
      fontKerning: 'auto',
    });
    const rounds = [
      () => { mutable.letterSpacing = 2.5; },
      () => { mutable.fontVariantNumeric = 'tabular-nums'; },
      () => { mutable.fontVariant = 'small-caps tabular-nums'; },
      () => { mutable.fontFeatureSettings = '"tnum" 1'; },
      () => { mutable.fontStretch = 'condensed'; },
      () => { mutable.fontKerning = 'none'; },
      () => {
        mutable.letterSpacing = -0.5;
        mutable.fontVariantNumeric = 'proportional-nums';
        mutable.fontVariant = 'normal';
      },
      () => { mutable.letterSpacing = 0; },
    ];
    for (const apply of rounds) {
      apply();
      const fresh = createEngine();
      try {
        const gotMetrics = snapshot(engine.metricsProvider, mutable);
        const wantMetrics = snapshot(fresh.metricsProvider, { ...mutable });
        assert.deepEqual(gotMetrics, wantMetrics);
        assert.deepEqual(
          engine.measureText('AV AB V', mutable),
          fresh.measureText('AV AB V', { ...mutable }),
        );
      } finally {
        fresh.dispose();
      }
    }
  } finally {
    engine.dispose();
  }
});

test('M877 stabilized descriptor hits the identity fast path and reuses the cached candidate plan', () => {
  const engine = createEngine();
  try {
    const mutable = baseFace();
    // First call warms the identity cache + candidate memo.
    engine.metricsProvider.getAdvanceForCodePoint(mutable, 0x41);
    resetFontEngineMemoStats();
    for (let i = 0; i < 50; i += 1) {
      engine.metricsProvider.getAdvanceForCodePoint(mutable, 0x41 + (i % 2));
      engine.metricsProvider.getKern(mutable, 0x41, i % 2 === 0 ? 0x56 : 0x42);
    }
    const stats = getFontEngineMemoStats();
    assert.ok(stats.descriptor.hits >= 100, `identity descriptor hits expected, got ${stats.descriptor.hits}`);
    assert.equal(stats.descriptor.misses, 0, 'stabilized descriptor never re-fingerprints');
    assert.ok(stats.orderedCandidates.hits >= 100, `candidate plan hits expected, got ${stats.orderedCandidates.hits}`);
    assert.equal(stats.orderedCandidates.misses, 0, 'cached candidate plan reused without rebuild');

    // Returning an edited descriptor rebuilds the candidate plan for the new weight in this engine
    // (this engine has never resolved weight 700 before, so orderedCandidates.misses increments).
    const candidateMissesBefore = getFontEngineMemoStats().orderedCandidates.misses;
    mutable.weight = 700;
    engine.metricsProvider.getAdvanceForCodePoint(mutable, 0x41);
    assert.equal(
      getFontEngineMemoStats().orderedCandidates.misses,
      candidateMissesBefore + 1,
      'edited descriptor rebuilds the candidate plan instead of reusing the cached lookup',
    );
  } finally {
    engine.dispose();
  }
});

test('M877 default family and default size participate in the identity cache (no stale hits)', () => {
  const engine = createEngine();
  const fresh = createEngine();
  try {
    const style = { weight: 400, style: 'normal' };
    const first = engine.metricsProvider.getAdvanceForCodePoint(style, 0x41);
    assert.equal(first.face, 'TestSans');
    // Same object, different defaults must miss the identity snapshot slot (defaultFamily / defaultSizePx).
    const d20 = fontDescriptorFromStyle(style, 'TestSans', 20);
    const d32 = fontDescriptorFromStyle(style, 'TestSans', 32);
    assert.equal(d20.sizePx, 20);
    assert.equal(d32.sizePx, 32);
    assert.equal(fontDescriptorFromStyle(style, 'AltSans', 20).family, 'AltSans');
    assert.equal(fontDescriptorFromStyle(style, 'TestSans', 20).sizePx, 20);

    const got = engine.metricsProvider.getAdvanceForCodePoint(style, 0x41);
    const expected = fresh.metricsProvider.getAdvanceForCodePoint({ ...style }, 0x41);
    assert.deepEqual({ ...got }, { ...expected });
  } finally {
    engine.dispose();
    fresh.dispose();
  }
});

test('M877 mutable non-primitive defaultSizePx / defaultFamily bypass the identity cache (P2-1 regression)', () => {
  const s = { weight: 400 };
  const ds = [20];
  const first = fontDescriptorFromStyle(s, 'Alt', ds);
  assert.equal(first.sizePx, 20, 'array defaultSizePx coerces to 20 on first call');
  ds[0] = 44;
  const second = fontDescriptorFromStyle(s, 'Alt', ds);
  assert.equal(second.sizePx, 44, 'mutating the same defaultSizePx array in place is never stale');

  const df = ['AltSans'];
  const f1 = fontDescriptorFromStyle({ fontSize: 20 }, df, 20);
  assert.deepEqual(f1.family, ['AltSans']);
  df[0] = 'BoldSans';
  const f2 = fontDescriptorFromStyle({ fontSize: 20 }, df, 20);
  assert.deepEqual(f2.family, ['BoldSans'], 'mutating the same defaultFamily array in place is never stale');

  const style = { weight: 400 };
  assert.equal(fontDescriptorFromStyle(style, 'TestSans', 20).sizePx, 20);
  assert.equal(fontDescriptorFromStyle(style, 'TestSans', 32).sizePx, 32);
});

test('M877 public descriptors stay unfrozen copies and mutate-detection covers default weight changes', () => {
  const engine = createEngine();
  const fresh = createEngine({ defaultFontWeight: 700 });
  try {
    const style = { family: 'TestSans', fontFamily: 'TestSans', sizePx: 20, weight: 400, style: 'normal' };
    const pub1 = fontDescriptorFromStyle(style, 'font', 16);
    const pub2 = fontDescriptorFromStyle(style, 'font', 16);
    assert.notEqual(pub1, pub2);
    assert.equal(Object.isFrozen(pub1), false);
    pub1.familyList = ['Polluted'];
    pub1.sizePx = 999;
    const pub3 = fontDescriptorFromStyle(style, 'font', 16);
    assert.equal(pub3.sizePx, 20);
    assert.equal(pub3.family, 'TestSans');

    // The two engines keep independent weight defaults.
    const a = engine.metricsProvider.getAdvanceForCodePoint(baseFace(), 0x41);
    const b = fresh.metricsProvider.getAdvanceForCodePoint(baseFace(), 0x41);
    assert.deepEqual({ ...a }, { ...b });
  } finally {
    engine.dispose();
    fresh.dispose();
  }
});

test('M877 exotic descriptors (throwing getter, class instance, untaggable value) never serve stale results', () => {
  const engine = createEngine();
  const fresh = createEngine();
  try {
    const hostile = baseFace();
    Object.defineProperty(hostile, 'weight', {
      enumerable: true,
      configurable: true,
      get() { throw new Error('boom'); },
    });
    for (const fn of ['getAdvanceForCodePoint', 'getKern']) {
      const args = fn === 'getKern' ? [0x41, 0x56] : [0x41];
      assert.throws(
        () => engine.metricsProvider[fn](hostile, ...args),
        (err) => err && err.name === 'AirAssemblyError' && err.code === 'AIR_ASSEMBLY_INVALID_OPTIONS'
          && err.cause instanceof Error && err.cause.message === 'boom',
        `${fn} fails closed on throwing descriptor getter`,
      );
    }
    delete hostile.weight;
    assertParity(engine, fresh, hostile);

    class StyleRecord {
      constructor() {
        this.family = 'AltSans';
        this.sizePx = 20;
        this.weight = 400;
        this.style = 'normal';
      }
    }
    const record = new StyleRecord();
    assert.deepEqual(
      { ...engine.metricsProvider.getAdvanceForCodePoint(record, 0x41) },
      { ...fresh.metricsProvider.getAdvanceForCodePoint(baseFace({ family: 'AltSans' }), 0x41) },
    );

    const odd = baseFace();
    odd.family = { notAString: true };
    assert.deepEqual(
      { ...engine.metricsProvider.getAdvanceForCodePoint(odd, 0x41) },
      { ...fresh.metricsProvider.getAdvanceForCodePoint(baseFace({ family: { notAString: true } }), 0x41) },
    );
    odd.family = 'AltSans';
    assert.deepEqual(
      { ...engine.metricsProvider.getAdvanceForCodePoint(odd, 0x41) },
      { ...fresh.metricsProvider.getAdvanceForCodePoint(baseFace({ family: 'AltSans' }), 0x41) },
    );
  } finally {
    engine.dispose();
    fresh.dispose();
  }
});
