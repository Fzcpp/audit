/**
 * M903 FONTDESCHITFAST: descriptor identity memo hit fast path.
 *
 * Locks:
 *   a) Frozen plain descriptor hit path performs ZERO Object.getOwnPropertyDescriptor calls
 *      (counted through a patched Object.getOwnPropertyDescriptor captured by the engine module
 *      before it loads) and still returns exact descriptor / candidate / glyph results;
 *   b) Differential fuzz (>= 20000 random operations): random plain / frozen / inherited /
 *      accessor / Proxy styles covering every DESCRIPTOR_STYLE_KEYS field, mutated in place
 *      between queries, always equal the uncached reference computation (fresh descriptor copies
 *      on a separate engine instance) — 0 mismatches;
 *   c) Frozen promotion after a live snapshot match is safe (mutation detected before freeze,
 *      frozen hits skip descriptor scans afterwards).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

let gopdCalls = 0;
const realGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
Object.getOwnPropertyDescriptor = function countedGetOwnPropertyDescriptor(target, key) {
  gopdCalls += 1;
  return realGetOwnPropertyDescriptor.call(this, target, key);
};

const {
  createAssemblyFontEngine,
  fontDescriptorFromStyle,
  parseFamilyListInput,
  getFontEngineMemoStats,
  resetFontEngineMemoStats,
} = await import('../../src/air-assembly/font-engine.mjs');
const { encodeFontAsset } = await import('../../src/air-font/font-asset.mjs');

const DESCRIPTOR_STYLE_KEYS = [
  'font', 'fontSize', 'family', 'fontFamily', 'fontFamilyList', 'familyList',
  'fontFamilyCss', 'familyCss', 'fontFamilyName', 'sizePx', 'fontSizePx',
  'weight', 'fontWeight', 'style', 'fontStyle', 'lineHeightPx', 'lineHeight',
];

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

function createEngine() {
  return createAssemblyFontEngine({
    fontAsset: { family: 'TestSans', asset: encodeFontAsset(assetFor()) },
    fontAssets: {
      AltSans: encodeFontAsset(assetFor({ fontHash: 0x11112222, advance: 500 })),
      BoldSans: encodeFontAsset(assetFor({ fontHash: 0x33334444, advance: 700 })),
    },
    fontFamily: 'TestSans',
    defaultFontSizePx: 20,
  });
}

function cloneForOracle(style) {
  if (style === null || typeof style !== 'object') return style;
  if (Array.isArray(style)) return style.slice();
  const proto = Object.getPrototypeOf(style);
  const clone = Object.create(proto);
  const keys = Object.keys(style);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    let value;
    try {
      value = style[key];
    } catch (_readError) {
      continue;
    }
    clone[key] = Array.isArray(value) && value !== null ? value.slice() : value;
  }
  return clone;
}

function safeOutcome(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, name: err && err.name, code: err && err.code, message: err && err.message };
  }
}

// Deterministic LCG so a failure is reproducible from the seed in the assertion message.
function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const FAMILY_VALUES = [
  'TestSans', 'AltSans', 'BoldSans', 'UnknownFamily', 'Foo, Bar', '"Foo, Bar", serif',
  'TestSans, AltSans', 'serif', 'monospace', '"Foo, Bar", sans-serif',
];
const FAMILY_LIST_VALUES = [
  ['TestSans'], ['AltSans', 'TestSans'], ['TestSans', 'AltSans'], ['BoldSans'],
  ['AltSans'], ['UnknownFamily'], ['TestSans', 'Local'],
];
const SIZE_VALUES = [12, 16, 20, 24, 32, 40, '20px', '1.5em', 0, -5, NaN, undefined, null];
const WEIGHT_VALUES = [100, 300, 400, 500, 700, 900, 'bold', 'normal', '700', '100 900', 'bolder', undefined];
const STYLE_VALUES = ['normal', 'italic', 'oblique', 'oblique 10deg', 'italic', '', undefined];
const FONT_VALUES = ['700 26px TestSans', 'italic 20px AltSans', 'normal 400 16px "Foo, Bar", serif',
  '900 32px BoldSans', '16px', undefined];
const CSS_VALUES = ['TestSans, AltSans', '"Foo, Bar", serif', 'AltSans', 'monospace, TestSans', '', undefined];
const LINE_HEIGHT_VALUES = [20, 24, 30, 1.2, 1.5, '30px', '1.4em', 0, -3, 'normal', undefined];

function randomScalarForKey(rng, key) {
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  if (key === 'family' || key === 'fontFamily' || key === 'fontFamilyName') return pick(FAMILY_VALUES);
  if (key === 'fontFamilyList' || key === 'familyList') return rng() < 0.35 ? pick(FAMILY_LIST_VALUES) : pick(FAMILY_VALUES);
  if (key === 'fontFamilyCss' || key === 'familyCss') return pick(CSS_VALUES);
  if (key === 'fontSize' || key === 'sizePx' || key === 'fontSizePx') return pick(SIZE_VALUES);
  if (key === 'weight' || key === 'fontWeight') return pick(WEIGHT_VALUES);
  if (key === 'style' || key === 'fontStyle') return pick(STYLE_VALUES);
  if (key === 'font') return pick(FONT_VALUES);
  if (key === 'lineHeightPx' || key === 'lineHeight') return pick(LINE_HEIGHT_VALUES);
  return undefined;
}

function randomStyle(rng, index) {
  const kind = rng();
  let proto = Object.prototype;
  let base = {};
  if (kind < 0.12) {
    proto = {
      fontWeight: rng() < 0.5 ? 700 : undefined,
      fontStyle: rng() < 0.5 ? 'italic' : undefined,
      family: rng() < 0.3 ? 'AltSans' : undefined,
    };
  } else if (kind < 0.2) {
    proto = null;
  }
  const style = proto === null ? Object.create(null) : Object.create(proto);
  // Seed 3..10 random keys from the full DESCRIPTOR_STYLE_KEYS list.
  const count = 3 + Math.floor(rng() * 8);
  for (let i = 0; i < count; i += 1) {
    const key = DESCRIPTOR_STYLE_KEYS[Math.floor(rng() * DESCRIPTOR_STYLE_KEYS.length)];
    const value = rng() < 0.15
      ? (() => {
        const arr = ['TestSans', 'AltSans'];
        if (rng() < 0.5) Object.freeze(arr);
        return arr;
      })()
      : randomScalarForKey(rng, key);
    if (value === undefined && rng() < 0.5) continue;
    if (key === 'fontFamilyList' || key === 'familyList' || key === 'fontFamilyCss' || key === 'familyCss') {
      if (Array.isArray(value)) {
        style[key] = value;
        continue;
      }
    }
    style[key] = value;
  }
  if (rng() < 0.25) Object.freeze(style);
  return style;
}

function mutateStyle(rng, style) {
  if (style === null || typeof style !== 'object') return;
  if (Object.isFrozen(style)) {
    // Frozen style must reject mutations; verify it stays intact (ESM strict mode throws).
    const key = DESCRIPTOR_STYLE_KEYS[Math.floor(rng() * DESCRIPTOR_STYLE_KEYS.length)];
    try {
      style[key] = randomScalarForKey(rng, key);
    } catch (_frozenError) {
      // Expected TypeError: frozen object is immutable.
    }
    return;
  }
  const op = rng();
  if (op < 0.45) {
    const key = DESCRIPTOR_STYLE_KEYS[Math.floor(rng() * DESCRIPTOR_STYLE_KEYS.length)];
    style[key] = randomScalarForKey(rng, key);
  } else if (op < 0.65) {
    const key = DESCRIPTOR_STYLE_KEYS[Math.floor(rng() * DESCRIPTOR_STYLE_KEYS.length)];
    delete style[key];
  } else if (op < 0.8) {
    const key = rng() < 0.5 ? 'familyList' : 'fontFamilyList';
    const current = style[key];
    if (Array.isArray(current) && !Object.isFrozen(current)) {
      const action = Math.floor(rng() * 4);
      if (action === 0) current.push(FAMILY_VALUES[Math.floor(rng() * FAMILY_VALUES.length)]);
      else if (action === 1) current[0] = FAMILY_VALUES[Math.floor(rng() * FAMILY_VALUES.length)];
      else if (action === 2) current.length = 0;
      else current.pop();
    } else if (Array.isArray(current) && Object.isFrozen(current)) {
      // Cannot mutate frozen array; replace field with a fresh array.
      style[key] = ['AltSans', 'TestSans'];
    } else {
      style[key] = ['TestSans', 'AltSans'];
    }
  } else if (op < 0.9) {
    Object.freeze(style);
  } else {
    // Replace all own fields with a fresh random field set (same identity).
    for (const key of Object.keys(style)) delete style[key];
    const count = 2 + Math.floor(rng() * 5);
    for (let i = 0; i < count; i += 1) {
      const key = DESCRIPTOR_STYLE_KEYS[Math.floor(rng() * DESCRIPTOR_STYLE_KEYS.length)];
      style[key] = randomScalarForKey(rng, key);
    }
  }
}

test('M903 frozen descriptor hit path performs zero getOwnPropertyDescriptor calls', () => {
  const engine = createEngine();
  try {
    const provider = engine.metricsProvider;
    const frozen = Object.freeze({
      family: 'AltSans',
      fontFamily: 'AltSans',
      fontSize: 24,
      fontWeight: 'bold',
      fontStyle: 'italic',
      lineHeight: 1.4,
      familyList: Object.freeze(['AltSans', 'TestSans']),
    });
    // Warm caches (snapshot build + candidate memo).
    const firstAdvance = provider.getAdvanceForCodePoint(frozen, 0x41);
    const firstKern = provider.getKern(frozen, 0x41, 0x56);
    const firstDescriptor = fontDescriptorFromStyle(frozen, 'TestSans', 20);

    gopdCalls = 0;
    resetFontEngineMemoStats();
    for (let i = 0; i < 300; i += 1) {
      provider.getAdvanceForCodePoint(frozen, 0x41);
      provider.getKern(frozen, 0x41, 0x56);
      fontDescriptorFromStyle(frozen, 'TestSans', 20);
    }
    const callsDuringHits = gopdCalls;
    assert.equal(callsDuringHits, 0, `frozen hit path must not call Object.getOwnPropertyDescriptor (got ${callsDuringHits})`);
    const stats = getFontEngineMemoStats();
    assert.ok(stats.descriptor.hits >= 900, `frozen descriptor hits expected, got ${stats.descriptor.hits}`);
    assert.ok(stats.orderedCandidates.hits >= 300, `frozen candidate hits expected, got ${stats.orderedCandidates.hits}`);

    assert.deepEqual(provider.getAdvanceForCodePoint(frozen, 0x41), firstAdvance);
    assert.equal(provider.getKern(frozen, 0x41, 0x56), firstKern);
    assert.deepEqual(fontDescriptorFromStyle(frozen, 'TestSans', 20), firstDescriptor);
  } finally {
    engine.dispose();
  }
});

test('M903 frozen promotion stays exact: live snapshot hits then freeze, mutation before freeze detected', () => {
  const engine = createEngine();
  const oracle = createEngine();
  try {
    const style = { family: 'TestSans', sizePx: 20, weight: 400, style: 'normal' };
    const base = oracle.metricsProvider.getAdvanceForCodePoint({ ...style }, 0x41);
    assert.deepEqual(engine.metricsProvider.getAdvanceForCodePoint(style, 0x41), base);
    // Warm live identity slot, then mutate and verify detection.
    style.weight = 700;
    assert.deepEqual(
      engine.metricsProvider.getAdvanceForCodePoint(style, 0x41),
      oracle.metricsProvider.getAdvanceForCodePoint({ ...style }, 0x41),
    );
    style.weight = 400;
    assert.deepEqual(
      engine.metricsProvider.getAdvanceForCodePoint(style, 0x41),
      oracle.metricsProvider.getAdvanceForCodePoint({ ...style }, 0x41),
    );
    // Freeze: next hit promotes the slot to the frozen fast path (zero gOPD afterwards).
    Object.freeze(style);
    engine.metricsProvider.getAdvanceForCodePoint(style, 0x41);
    gopdCalls = 0;
    for (let i = 0; i < 50; i += 1) engine.metricsProvider.getAdvanceForCodePoint(style, 0x42);
    assert.equal(gopdCalls, 0, 'promoted frozen slot uses the zero-gOPD hit path');
    assert.deepEqual(
      engine.metricsProvider.getAdvanceForCodePoint(style, 0x41),
      oracle.metricsProvider.getAdvanceForCodePoint({ ...style }, 0x41),
    );
  } finally {
    engine.dispose();
    oracle.dispose();
  }
});

test('M903 descriptor/advance/kern differential fuzz >=20000 ops with in-place mutation: 0 mismatches', () => {
  const engine = createEngine();
  const oracle = createEngine();
  const fast = engine.metricsProvider;
  const reference = oracle.metricsProvider;
  try {
    const seed = 0x9e3779b9;
    const rng = makeRng(seed);
    const POOL = 32;
    const pool = [];
    for (let i = 0; i < POOL; i += 1) pool.push(randomStyle(rng, i));

    const CODE_POINTS = [0x20, 0x41, 0x42, 0x56, 0x4e2d];
    const mismatches = [];
    const TOTAL_OPS = 20000;
    for (let op = 0; op < TOTAL_OPS; op += 1) {
      const idx = Math.floor(rng() * POOL);
      let style = pool[idx];
      const action = rng();
      if (action < 0.45) {
        mutateStyle(rng, style);
        continue;
      }
      if (action < 0.5) {
        pool[idx] = randomStyle(rng, idx);
        style = pool[idx];
      }
      const query = rng();
      const oracleStyle = cloneForOracle(style);
      try {
        if (query < 0.35) {
          const got = safeOutcome(() => fontDescriptorFromStyle(style, 'TestSans', 20));
          const want = safeOutcome(() => fontDescriptorFromStyle(oracleStyle, 'TestSans', 20));
          if (JSON.stringify(got) !== JSON.stringify(want)) {
            mismatches.push({ op, query: 'descriptor', got, want });
          }
        } else if (query < 0.6) {
          const cp = CODE_POINTS[Math.floor(rng() * CODE_POINTS.length)];
          const got = safeOutcome(() => fast.getAdvanceForCodePoint(style, cp));
          const want = safeOutcome(() => reference.getAdvanceForCodePoint(oracleStyle, cp));
          if (JSON.stringify(got) !== JSON.stringify(want)) {
            mismatches.push({ op, query: 'advance', cp, got, want });
          }
        } else if (query < 0.8) {
          const left = CODE_POINTS[Math.floor(rng() * CODE_POINTS.length)];
          const right = CODE_POINTS[Math.floor(rng() * CODE_POINTS.length)];
          const got = safeOutcome(() => fast.getKern(style, left, right));
          const want = safeOutcome(() => reference.getKern(oracleStyle, left, right));
          if (JSON.stringify(got) !== JSON.stringify(want)) {
            mismatches.push({ op, query: 'kern', left, right, got, want });
          }
        } else if (query < 0.9) {
          const got = safeOutcome(() => fast.getMetrics(style));
          const want = safeOutcome(() => reference.getMetrics(oracleStyle));
          if (JSON.stringify(got) !== JSON.stringify(want)) {
            mismatches.push({ op, query: 'metrics', got, want });
          }
        } else {
          const cp = CODE_POINTS[Math.floor(rng() * CODE_POINTS.length)];
          const got = safeOutcome(() => fast.getFontId(style, cp));
          const want = safeOutcome(() => reference.getFontId(oracleStyle, cp));
          if (JSON.stringify(got) !== JSON.stringify(want)) {
            mismatches.push({ op, query: 'fontId', cp, got, want });
          }
        }
      } catch (err) {
        mismatches.push({ op, query: 'threw-outside-guard', error: String(err && err.stack || err) });
      }
      if (mismatches.length >= 5) break;
    }
    assert.equal(mismatches.length, 0, `seed=${seed} mismatches=${JSON.stringify(mismatches, null, 2)}`);
  } finally {
    engine.dispose();
    oracle.dispose();
  }
});

test('M903 exotic styles (accessor, Proxy, non-plain prototype, mutated Object reference) never serve stale results', () => {
  const engine = createEngine();
  const oracle = createEngine();
  const fast = engine.metricsProvider;
  const reference = oracle.metricsProvider;
  try {
    // Own accessor properties: snapshot building must reject and recompute every call.
    let dynamicWeight = 400;
    const accessor = { family: 'TestSans', sizePx: 20 };
    Object.defineProperty(accessor, 'weight', {
      enumerable: true,
      configurable: true,
      get() { return dynamicWeight; },
    });
    for (const w of [400, 700, 400]) {
      dynamicWeight = w;
      assert.deepEqual(
        safeOutcome(() => fast.getAdvanceForCodePoint(accessor, 0x41)),
        safeOutcome(() => reference.getAdvanceForCodePoint(cloneForOracle(accessor), 0x41)),
        `accessor weight=${w}`,
      );
    }

    // Frozen object wrapped in a Proxy whose get trap supplies values for ABSENT keys (spec-valid:
    // inventing a value for an own non-writable property would throw TypeError inside the get trap).
    const frozenTarget = Object.freeze({ family: 'TestSans', sizePx: 20, style: 'normal' });
    let proxyWeight = 400;
    const proxied = new Proxy(frozenTarget, {
      get(target, key, receiver) {
        if (key === 'fontWeight') return proxyWeight;
        return Reflect.get(target, key, receiver);
      },
    });
    for (const w of [400, 700, 300, 700, 400]) {
      proxyWeight = w;
      const want = safeOutcome(() => reference.getAdvanceForCodePoint(
        { ...frozenTarget, fontWeight: w }, 0x41,
      ));
      const got = safeOutcome(() => fast.getAdvanceForCodePoint(proxied, 0x41));
      assert.deepEqual(got, want, `proxy get-trap absent fontWeight=${w}`);
    }

    // Proxy lying about an own frozen data property triggers a spec TypeError inside `p.weight`,
    // which `safeGet` catches and treats as absent — same as an uncached compute.
    const frozenWithWeight = Object.freeze({ family: 'TestSans', sizePx: 20, weight: 400, style: 'normal' });
    const lyingProxy = new Proxy(frozenWithWeight, {
      get(target, key, receiver) {
        if (key === 'weight') return 700;
        return Reflect.get(target, key, receiver);
      },
    });
    assert.equal(fontDescriptorFromStyle(lyingProxy).weight, 400, 'lying frozen weight get throws -> safeGet fallback 400');
    assert.equal(fontDescriptorFromStyle(lyingProxy).weight, 400, 'repeat stays identical');

    // Non-plain prototype (class instance) keeps working through the conservative path.
    class StyleRecord {
      constructor() { this.family = 'AltSans'; this.sizePx = 20; this.weight = 400; this.style = 'normal'; }
    }
    const record = new StyleRecord();
    const recGot = fast.getAdvanceForCodePoint(record, 0x41);
    const recWant = reference.getAdvanceForCodePoint({ family: 'AltSans', sizePx: 20, weight: 400, style: 'normal' }, 0x41);
    assert.deepEqual({ ...recGot }, { ...recWant });

    // Inherited-props object mutated through its own shadowing value.
    const proto = { fontWeight: 700, family: 'AltSans' };
    const inherited = Object.create(proto);
    inherited.sizePx = 20;
    assert.deepEqual(
      fast.getAdvanceForCodePoint(inherited, 0x41),
      reference.getAdvanceForCodePoint({ fontFamily: 'AltSans', fontWeight: 700, sizePx: 20 }, 0x41),
    );
    inherited.weight = 400;
    assert.deepEqual(
      fast.getAdvanceForCodePoint(inherited, 0x41),
      reference.getAdvanceForCodePoint({ fontFamily: 'AltSans', weight: 400, sizePx: 20 }, 0x41),
    );
  } finally {
    engine.dispose();
    oracle.dispose();
  }
});

test('M903 parseFamilyListInput LRU memo stays value-exact across string and array inputs', () => {
  resetFontEngineMemoStats();
  const matched = parseFamilyListInput('Consolas, Segoe UI Symbol, sans-serif');
  for (let i = 0; i < 50; i += 1) {
    const again = parseFamilyListInput('Consolas, Segoe UI Symbol, sans-serif');
    assert.deepEqual(again, matched);
    again.names.push('Mutated');
    assert.notEqual(again.names, matched.names);
  }
  // Distinct string and array inputs keep separate memo entries (same names, different inputs).
  assert.deepEqual(parseFamilyListInput(['Consolas', 'Segoe UI Symbol', 'sans-serif']), matched);
  assert.deepEqual(parseFamilyListInput('"Foo, Bar", serif'), {
    names: ['Foo, Bar', 'serif'], css: '"Foo, Bar", serif',
  });
  assert.equal(parseFamilyListInput(''), null);
  assert.equal(parseFamilyListInput(null), null);
  const stats = getFontEngineMemoStats().familyList;
  assert.ok(stats.hits > 0, 'memo hits recorded');
  assert.ok(stats.size > 0 && stats.size <= 1024, `familyList memo bounded, got ${stats.size}`);
});

test('M903 r1 P1-1: accessor converted after live snapshot then frozen must not promote to frozenVerified (no stale getter closure value)', () => {
  const engine = createEngine();
  const oracle = createEngine();
  try {
    const fast = engine.metricsProvider;
    const reference = oracle.metricsProvider;
    let liveSize = 20;
    const style = { family: 'TestSans', weight: 400, style: 'normal', fontSize: 20 };
    // Warm a live (unfrozen) identity-cache slot: fontSize is recorded as an own data slot.
    assert.equal(fast.getAdvanceForCodePoint(style, 0x41).advance, 20 * (620 / 1000));
    // Turn fontSize into an accessor backed by a mutable closure variable, then freeze `style`.
    Object.defineProperty(style, 'fontSize', {
      enumerable: true,
      configurable: true,
      get() { return liveSize; },
    });
    Object.freeze(style);
    // First frozen read: getter returns 20 (matches old snapshot) — must NOT promote frozenVerified.
    assert.equal(fontDescriptorFromStyle(style, 'TestSans', 20).sizePx, 20);
    assert.equal(fast.getAdvanceForCodePoint(style, 0x41).advance, reference.getAdvanceForCodePoint({ family: 'TestSans', weight: 400, style: 'normal', fontSize: 20 }, 0x41).advance);

    liveSize = 24;
    const expectedDesc = fontDescriptorFromStyle({ family: 'TestSans', weight: 400, style: 'normal', fontSize: 24 }, 'TestSans', 20);
    const gotDesc = fontDescriptorFromStyle(style, 'TestSans', 20);
    assert.equal(gotDesc.sizePx, 24, `frozen accessor slot must re-read getter: got sizePx ${gotDesc.sizePx}, want 24`);
    assert.deepEqual(gotDesc, expectedDesc);
    assert.deepEqual(
      { ...fast.getAdvanceForCodePoint(style, 0x41) },
      { ...reference.getAdvanceForCodePoint({ family: 'TestSans', weight: 400, style: 'normal', fontSize: 24 }, 0x41) },
      'advance after getter closure mutation must match uncached oracle (14.88 not 12.4)',
    );
    assert.equal(
      fast.getAdvanceForCodePoint(style, 0x41).advance,
      reference.getAdvanceForCodePoint({ family: 'TestSans', weight: 400, style: 'normal', fontSize: 24 }, 0x41).advance,
    );

    liveSize = 16;
    assert.equal(fontDescriptorFromStyle(style, 'TestSans', 20).sizePx, 16);
    assert.equal(
      fast.getAdvanceForCodePoint(style, 0x41).advance,
      reference.getAdvanceForCodePoint({ family: 'TestSans', weight: 400, style: 'normal', fontSize: 16 }, 0x41).advance,
    );
  } finally {
    engine.dispose();
    oracle.dispose();
  }
});
