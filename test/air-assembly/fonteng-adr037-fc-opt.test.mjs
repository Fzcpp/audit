/**
 * M1220 ADR-037: font-engine fail-closed single-path mutation tests.
 * Verifies host shaper / fontFamilyStrId resolver / getter / kernel failures
 * propagate typed errors with `cause` and never fall back to alternate paths.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createAssemblyFontEngine,
  fontDescriptorFromStyle,
  firstFontFamilyName,
  parseFamilyListInput,
} from '../../src/air-assembly/font-engine.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import {
  TEXT_LAYOUT_KERNEL_ABI,
  TEXT_LAYOUT_KERNEL_ERROR,
  TextLayoutKernelError,
} from '../../src/air-font/text-layout.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const FAF1_FIXTURE_URL = new URL(
  '../../crates/audit-layout-kernel/tests/fixtures/text_layout_v1_font.faf1',
  import.meta.url,
);

export const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';

function assetBytes(family) {
  return encodeFontAsset({
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash: 0x1234abcd,
    familyName: family,
    codePoints: [0x20, 0x41, 0x42],
    advancesUnits: [250, 600, 600],
    kernPairsUnits: [],
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  });
}

function baseEngineOptions(extra = {}) {
  return {
    fontAsset: { family: 'TestSans', asset: assetBytes('TestSans') },
    fontFamily: 'TestSans',
    defaultFontSizePx: 20,
    ...extra,
  };
}

function assertTypedWithCause(err, expectedCause) {
  assert.equal(err && err.name, 'AirAssemblyError');
  assert.equal(err.code, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS);
  assert.ok(typeof err.message === 'string' && err.message.length > 0);
  let cur = err;
  let found = false;
  while (cur) {
    if (cur === expectedCause) { found = true; break; }
    cur = cur.cause;
  }
  assert.ok(found, 'expected original cause on error cause chain');
  assert.equal(err.cause, expectedCause);
  return true;
}

test('M1220 ADR-037 shaper.hasFamily throw propagates typed and skips openedFamilies fallback', () => {
  const boom = new Error('host shaper hasFamily failure');
  let openedFallbackCalls = 0;
  const engine = createAssemblyFontEngine(baseEngineOptions({
    shaper: {
      hasFamily() {
        throw boom;
      },
      openFace() {
        openedFallbackCalls += 1;
        return {};
      },
      getAdvance() {
        openedFallbackCalls += 1;
        return 10;
      },
      getMetrics() {
        openedFallbackCalls += 1;
        return { ascent: 16, descent: 4, lineHeightPx: 20 };
      },
    },
  }));
  try {
    assert.throws(
      () => engine.hasRegisteredFamily('TestSans'),
      (err) => assertTypedWithCause(err, boom),
    );
    assert.equal(openedFallbackCalls, 0, 'no fallback metric/openFace call ran after shaper error');
  } finally {
    engine.dispose();
  }
});

test('M1220 ADR-037 fontFamilyStrId host resolver throw never falls back to style.family', () => {
  const resolverCause = new Error('interned font family table corrupt');
  let resolverThrew = false;
  let fallbackAfterThrow = 0;
  const engine = createAssemblyFontEngine(baseEngineOptions({
    resolveFontFamilyList() {
      resolverThrew = true;
      throw resolverCause;
    },
  }));
  const hostileStyle = {
    fontFamilyStrId: 7,
    get family() {
      if (resolverThrew) fallbackAfterThrow += 1;
      return 'FallbackShouldNeverRun';
    },
  };
  try {
    assert.throws(
      () => engine.layoutText({ text: 'AB', font: hostileStyle }),
      (err) => assertTypedWithCause(err, resolverCause),
    );
    assert.equal(fallbackAfterThrow, 0, 'style.family fallback leg never ran after resolver failure');
  } finally {
    engine.dispose();
  }
});

test('M1220 ADR-037 throwing option/style getters fail closed with cause (no default fallback)', () => {
  const engine = createAssemblyFontEngine(baseEngineOptions());
  try {
    const optionCause = new Error('options ownKeys trap');
    const hostileOptions = new Proxy({ text: 'AB' }, {
      ownKeys() {
        throw optionCause;
      },
    });
    assert.throws(
      () => engine.layoutText(hostileOptions),
      (err) => assertTypedWithCause(err, optionCause),
    );

    const fontCause = new Error('fontFamily getter trap');
    let fontFamilyThrew = false;
    let familyFallbackReads = 0;
    const hostileFont = {
      get fontFamily() {
        fontFamilyThrew = true;
        throw fontCause;
      },
      get family() {
        if (fontFamilyThrew) familyFallbackReads += 1;
        return 'FallbackFamily';
      },
    };
    assert.throws(
      () => engine.measureText('AB', hostileFont),
      (err) => assertTypedWithCause(err, fontCause),
    );
    assert.equal(familyFallbackReads, 0);

    const propCause = new Error('family getter trap');
    let familyThrew = false;
    const familyFallback = new Proxy({ family: 'TestSans', sizePx: 20 }, {
      get(target, prop) {
        if (prop === 'font') return undefined;
        if (prop === 'family') {
          familyThrew = true;
          throw propCause;
        }
        return Reflect.get(target, prop);
      },
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'family' && familyThrew) return undefined;
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    assert.throws(
      () => fontDescriptorFromStyle(familyFallback, 'DefaultFamily', 16),
      (err) => err && err.code === 'AIR_ASSEMBLY_INVALID_OPTIONS' && err.cause !== undefined,
    );

    const textCause = new Error('Symbol.toPrimitive trap');
    assert.throws(
      () => engine.measureText({ [Symbol.toPrimitive]() { throw textCause; } }),
      (err) => assertTypedWithCause(err, textCause),
    );


  } finally {
    engine.dispose();
  }
});

test('M1220/ADR-038 CSS newline bad-string throws FontStackError while EOF auto-closes, no lenient fallback', () => {
  assert.doesNotThrow(
    () => parseFamilyListInput('Arial, "unclosed string'),
    'CSS Syntax: EOF inside quoted string auto-closes to a valid string token',
  );
  assert.throws(
    () => parseFamilyListInput('Arial, "bad\nstring"'),
    (err) => err && err.code === 'AIR_FONT_STACK_INVALID_CSS_VALUE',
  );
  assert.throws(
    () => firstFontFamilyName('"dangling\\'),
    (err) => err && err.code === 'AIR_FONT_STACK_INVALID_CSS_VALUE',
  );
});

test('M1220 ADR-037 kernel air_layout_text_measure failure propagates typed and never falls back to JS oracle', () => {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL))), {});
  const real = instance.exports;
  const spied = { ...real, memory: real.memory };
  for (const key of Object.keys(real)) spied[key] = real[key];
  let kernelCalls = 0;
  spied.air_layout_text_measure = () => {
    kernelCalls += 1;
    return TEXT_LAYOUT_KERNEL_ABI.STATUS.FONT_ADVANCE;
  };
  const engine = createAssemblyFontEngine({
    shaperExports: spied,
    fontAsset: new Uint8Array(readFileSync(FAF1_FIXTURE_URL)),
    fontFamily: 'FixtureSans',
    defaultFontSizePx: 16,
  });
  try {
    for (let i = 0; i < 2; i += 1) {
      assert.throws(
        () => engine.measureText('alpha beta', { family: 'FixtureSans', sizePx: 16, whiteSpace: 'nowrap' }),
        (err) => err instanceof TextLayoutKernelError
          && err.code === TEXT_LAYOUT_KERNEL_ERROR.KERNEL_STATUS
          && err.status === TEXT_LAYOUT_KERNEL_ABI.STATUS.FONT_ADVANCE,
      );
    }
    assert.ok(kernelCalls >= 2, 'kernel measure was called on each layout attempt');
    assert.equal(engine.getStats().textLayoutKernel, 'unified-core');
  } finally {
    engine.dispose();
  }
});
