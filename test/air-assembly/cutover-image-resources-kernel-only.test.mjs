// M565: image-resources position/length parsing runs through the value core
// kernel only (`adapter.parseBackgroundPosition` + `adapter.parseLength`),
// with zero JS parseBackgroundPosition / parseLength fallback.
//
// Uses the committed unified core `crates/audit-core/dist/audit_core.wasm`
// (which carries both `air_style_value_parse_background_position` and
// `air_style_value_parse_length`; `air_style_value_parse_bg_position` does not
// exist — confirmed against `value-core-adapter.mjs` and wasm exports).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
  VALUE_CORE_ADAPTER_ERROR,
  VALUE_CORE_FUNCTION_EXPORTS,
} from '../../src/air-style/value-core-adapter.mjs';
import { splitValueTokens } from '../../src/air-style/value-tokenize.mjs';
import * as imageResources from '../../src/air-assembly/image-resources.mjs';

const {
  resolveObjectPositionOffsets,
  resolveObjectFitConcrete,
} = imageResources;

const POSITION_EXPORT = 'air_style_value_parse_background_position';
const LENGTH_EXPORT = 'air_style_value_parse_length';

assert.ok(VALUE_CORE_FUNCTION_EXPORTS.includes(LENGTH_EXPORT));
assert.equal(VALUE_CORE_FUNCTION_EXPORTS.includes('air_style_value_parse_bg_position'), false);

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const wasmBytes = readFileSync(WASM_URL);
const realInstance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
const realExports = realInstance.exports;
assert.equal(typeof realExports[POSITION_EXPORT], 'function');
assert.equal(typeof realExports[LENGTH_EXPORT], 'function');

const INITIAL_PROVIDER = getValueCoreAdapterProvider();
const EPS = 1e-5;
const CW = 300;
const CH = 200;
const IW = 120;
const IH = 80;
const FREE_X = CW - IW;
const FREE_Y = CH - IH;
const CENTER = { x: FREE_X / 2, y: FREE_Y / 2 };

const EXPECTED_EXPORT_KEYS = Object.freeze([
  'IMAGE_PAGE_BASE',
  'createImageElementLike',
  'createImageEncodingError',
  'createImageResourceLoader',
  'default',
  'extractCssUrlTarget',
  'fetchableImageSourceOf',
  'firstCssUrlTargetOf',
  'intersectImageRects',
  'isEmptyImageSource',
  'isNonFetchableImageValue',
  'normalizeImageDescriptors',
  'normalizeImageRendering',
  'normalizeObjectFitKeyword',
  'resolveImageSource',
  'resolveObjectFitConcrete',
  'resolveObjectPositionOffsets',
  'resolveSvgIntrinsicSize',
]);

function spyCounters() {
  return {
    [POSITION_EXPORT]: 0,
    [LENGTH_EXPORT]: 0,
  };
}

function makeSpyExports(counts) {
  const target = Object.create(null);
  for (const key of Object.keys(realExports)) {
    const value = realExports[key];
    target[key] = typeof value === 'function'
      ? (...args) => {
        if (key in counts) counts[key] += 1;
        return value.apply(realExports, args);
      }
      : value;
  }
  return target;
}

// Plain wrapper object (a raw Proxy over the wasm exports table is rejected by
// JS Proxy invariants: wasm export properties are non-configurable data props).
// `air_style_value_error_code` mirrors the status returned by every
// status-returning value export, so faulting one endpoint never poisons a
// different value parse that runs on the same bound adapter.
const VALUE_ERROR_SLOT_ACCESSORS = new Set([
  'air_style_value_abi_version',
  'air_style_value_error_code',
  'air_style_value_result_count',
  'air_style_value_result_ptr',
  'air_style_value_result_stride',
  'air_style_value_text_len',
  'air_style_value_text_ptr',
]);
function mirrorsErrorSlot(key) {
  return key.startsWith('air_style_value_') && !VALUE_ERROR_SLOT_ACCESSORS.has(key);
}
function wrapExports(overrides = {}) {
  let lastErrorCode = 0;
  const out = { memory: realExports.memory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory' || key === 'air_style_value_error_code') continue;
    out[key] = (...args) => {
      const status = realExports[key](...args);
      if (mirrorsErrorSlot(key)) lastErrorCode = status >>> 0;
      return status;
    };
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (key === 'air_style_value_error_code') continue;
    out[key] = (...args) => {
      const status = value(...args);
      if (mirrorsErrorSlot(key)) lastErrorCode = status >>> 0;
      return status;
    };
  }
  out.air_style_value_error_code = () => lastErrorCode;
  return out;
}

// Fault binding that mirrors the kernel error slot: returning status 11 from a
// parse export also makes `air_style_value_error_code()` report 11.
function makeFaultExports(faultName, faultStatus) {
  return wrapExports({ [faultName]: () => faultStatus });
}

function withProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

function isOobFault(err) {
  return err instanceof ValueCoreAdapterError
    && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
    && err.status === 11;
}

function isUnboundFault(err) {
  return err instanceof ValueCoreAdapterError
    && typeof err.code === 'string'
    && err.code.length > 0;
}

function assertClose(actual, expected, label) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= EPS, `${label}: ${actual} !== ${expected}`);
}

function keywordPercent(token, axis) {
  const t = token.trim().toLowerCase();
  if (t === 'center') return 0.5;
  if (axis === 'x') {
    if (t === 'left' || t === 'start') return 0;
    if (t === 'right' || t === 'end') return 1;
  } else {
    if (t === 'top' || t === 'start') return 0;
    if (t === 'bottom' || t === 'end') return 1;
  }
  return null;
}

function lengthPx(text, freeSpace, adapter) {
  const len = adapter.parseLength(text);
  assert.ok(len && len.unit !== 'auto' && len.unit !== 'none', `adapter.parseLength(${text}) expected length`);
  const resolved = adapter.resolveLength(len, { percentBase: freeSpace, viewport: { width: 0, height: 0 } });
  assert.ok(resolved !== null && Number.isFinite(resolved), `resolveLength(${text}) expected finite`);
  return resolved;
}

function axisValue(token, axis, freeSpace, adapter) {
  const pct = keywordPercent(token, axis);
  if (pct !== null) return pct * freeSpace;
  return lengthPx(token, freeSpace, adapter);
}

function edgeValue(keyword, offsetText, freeSpace, adapter) {
  const kw = keyword.trim().toLowerCase();
  const fromEnd = kw === 'right' || kw === 'bottom';
  const base = fromEnd ? freeSpace : 0;
  const px = offsetText === undefined ? 0 : lengthPx(offsetText, freeSpace, adapter);
  return fromEnd ? base - px : base + px;
}

// Independent expected { x, y } derived only from adapter outputs.
function expectedOffsetsFromAdapter(text, adapter, cw = CW, ch = CH, iw = IW, ih = IH) {
  const freeX = cw - iw;
  const freeY = ch - ih;
  const canonical = adapter.parseBackgroundPosition(text);
  if (canonical === null) return { x: freeX / 2, y: freeY / 2 };
  const tokens = splitValueTokens(canonical.trim());
  if (tokens.some((t) => t.endsWith(','))) return { x: freeX / 2, y: freeY / 2 };
  if (tokens.length === 2) {
    return {
      x: axisValue(tokens[0], 'x', freeX, adapter),
      y: axisValue(tokens[1], 'y', freeY, adapter),
    };
  }
  if (tokens.length === 3 || tokens.length === 4) {
    let x = null;
    let y = null;
    let i = 0;
    while (i < tokens.length) {
      const kw = tokens[i].trim().toLowerCase();
      const isX = kw === 'left' || kw === 'right';
      const isY = kw === 'top' || kw === 'bottom';
      if (!isX && !isY) return { x: freeX / 2, y: freeY / 2 };
      const axis = isX ? 'x' : 'y';
      const free = isX ? freeX : freeY;
      let value = edgeValue(kw, undefined, free, adapter);
      let consumed = 1;
      if (i + 1 < tokens.length) {
        const next = tokens[i + 1].trim().toLowerCase();
        const nextIsKeyword = keywordPercent(next, axis) !== null || keywordPercent(next, isX ? 'y' : 'x') !== null;
        if (!nextIsKeyword) {
          value = edgeValue(kw, tokens[i + 1], free, adapter);
          consumed = 2;
        }
      }
      if (isX) x = value;
      else y = value;
      i += consumed;
    }
    if (x !== null && y !== null) return { x, y };
  }
  return { x: freeX / 2, y: freeY / 2 };
}

test('M565 source hygiene: exports unchanged, no JS position/length parser imports, LF, 0 node: imports', () => {
  assert.deepEqual(Object.keys(imageResources).sort(), EXPECTED_EXPORT_KEYS);
  const source = readFileSync(new URL('../../src/air-assembly/image-resources.mjs', import.meta.url), 'utf8');
  assert.equal(source.includes('\r'), false, 'LF only');
  assert.equal(source.includes('node:'), false, 'no node: references in src file');
  // Named-import scan: both position and length parsing route through the bound
  // value core adapter (`requireValueCoreAdapter(...)`), so neither parser may
  // be imported from any module, `resolveLength` is an adapter method call, and
  // `splitValueTokens` comes from the pure tokenize leaf.
  const namedImports = [];
  for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*'([^']+)'/g)) {
    for (const raw of match[1].split(',')) {
      const name = raw.trim();
      if (name) namedImports.push({ name, from: match[2] });
    }
  }
  const allowedImports = new Set([
    './errors.mjs',
    '../air-webhost/url.mjs',
    '../air-style/value-tokenize.mjs',
    '../air-style/value-core-adapter.mjs',
  ]);
  const importSpecifiers = [...source.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.ok(importSpecifiers.length > 0, 'image-resources.mjs has imports');
  for (const spec of importSpecifiers) {
    assert.ok(allowedImports.has(spec), `image-resources.mjs import ${spec} is allowlisted`);
  }
  assert.deepEqual(importSpecifiers.slice().sort(), [...allowedImports].sort(), 'image-resources.mjs imports match the exact allowlist');
  assert.equal(allowedImports.has('./evil-external-value-parser.mjs'), false, 'allowlist rejects an unknown parser specifier');
  for (const parser of ['parseBackgroundPosition', 'parseLength', 'resolveLength']) {
    assert.equal(
      namedImports.some((entry) => entry.name === parser),
      false,
      `${parser} is never imported as a named binding`,
    );
  }
  const adapterImports = namedImports.filter((entry) => entry.from.endsWith('value-core-adapter.mjs'));
  assert.ok(adapterImports.length > 0, 'value-core-adapter import present');
  assert.ok(
    adapterImports.some((entry) => entry.name === 'resolveValueCoreAdapter'),
    'resolveValueCoreAdapter imported from the value core adapter',
  );
  for (const operation of ['parseBackgroundPosition', 'parseLength', 'resolveLength']) {
    assert.ok(
      source.includes(`requireValueCoreAdapter('${operation}')`),
      `${operation} routes through the bound value core adapter`,
    );
  }
  assert.ok(source.split(/\bresolveLength\b/).length > 2, 'resolveLength has live call sites');
  const tokenizeImports = namedImports.filter((entry) => entry.name === 'splitValueTokens');
  assert.ok(tokenizeImports.length > 0, 'splitValueTokens import present');
  assert.ok(
    tokenizeImports.every((entry) => entry.from.endsWith('value-tokenize.mjs')),
    'splitValueTokens imported from the value-tokenize leaf',
  );
});

test('M565 kernel routing + adapter parity: keywords, 2/4-value offsets (%/px/calc), and invalid CSS', () => {
  const adapter = createValueCoreAdapter({ exports: realExports, memory: realExports.memory });

  const strings = [
    'center',
    'top left',
    'right bottom',
    '25% 10px',
    '10px 25%',
    'calc(100% - 20px) 25%',
    '10px calc(100% - 20px)',
    'right 10px bottom 20%',
    'left calc(10px + 5%) top 15%',
    'right 5% bottom 12px',
    'bottom 20% right 10px',
    'left 10px top 20px',
  ];
  const invalidStrings = [
    'bogus',
    'left right',
    'auto',
    'left 10px top 20px extra',
    'calc(bogus)',
  ];
  // Multi-layer canonical text is rejected by the single-layer image helper
  // (comma between top-level tokens) and falls back to centered.
  const multiLayer = '10px, 20px';

  const counts = spyCounters();
  const spyExports = makeSpyExports(counts);
  const spyBinding = { exports: spyExports, memory: realExports.memory };

  withProvider(spyBinding, () => {
    for (const text of [...strings, ...invalidStrings, multiLayer]) {
      const actual = resolveObjectPositionOffsets(text, CW, CH, IW, IH);
      const expected = expectedOffsetsFromAdapter(text, adapter);
      assertClose(actual.x, expected.x, `resolveObjectPositionOffsets(${text}).x`);
      assertClose(actual.y, expected.y, `resolveObjectPositionOffsets(${text}).y`);

      // Array token form routes through parseBackgroundPosition too.
      const fromArray = resolveObjectPositionOffsets(text.split(/\s+/), CW, CH, IW, IH);
      assertClose(fromArray.x, expected.x, `array(${text}).x`);
      assertClose(fromArray.y, expected.y, `array(${text}).y`);

      // Top-level resolveObjectFitConcrete delegates to the same position parser.
      const fit = resolveObjectFitConcrete({
        fit: 'none',
        position: text,
        contentRect: { x: 10, y: 20, w: CW, h: CH },
        natural: { width: IW, height: IH },
      });
      assert.equal(fit.broken, false);
      assertClose(fit.concreteRect.x, 10 + expected.x, `fit(${text}).x`);
      assertClose(fit.concreteRect.y, 20 + expected.y, `fit(${text}).y`);
    }
  });

  assert.ok(counts[POSITION_EXPORT] > 0, `expected ${POSITION_EXPORT} spy > 0, got ${counts[POSITION_EXPORT]}`);
  assert.ok(counts[LENGTH_EXPORT] > 0, `expected ${LENGTH_EXPORT} spy > 0, got ${counts[LENGTH_EXPORT]}`);

  // Specific literal goldens (free space 180 x 120) double-check adapter parity.
  withProvider(adapter, () => {
    assert.deepEqual(resolveObjectPositionOffsets('center', CW, CH, IW, IH), { x: 90, y: 60 });
    assert.deepEqual(resolveObjectPositionOffsets('top left', CW, CH, IW, IH), { x: 0, y: 0 });
    assert.deepEqual(resolveObjectPositionOffsets('right bottom', CW, CH, IW, IH), { x: 180, y: 120 });
    assert.deepEqual(resolveObjectPositionOffsets('right 10px bottom 20%', CW, CH, IW, IH), { x: 170, y: 96 });
    assert.deepEqual(resolveObjectPositionOffsets('25% 10px', CW, CH, IW, IH), { x: 45, y: 10 });
    assert.deepEqual(resolveObjectPositionOffsets('bogus', CW, CH, IW, IH), CENTER);
    assert.deepEqual(resolveObjectPositionOffsets('left right', CW, CH, IW, IH), CENTER);
  });

  // Component { x, y } object path calls parseLengthViaValueCore only.
  const lengthCounts = spyCounters();
  const lengthSpyExports = makeSpyExports(lengthCounts);
  withProvider({ exports: lengthSpyExports, memory: realExports.memory }, () => {
    const objPos = resolveObjectPositionOffsets({ x: 'calc(10px + 5%)', y: '25%' }, CW, CH, IW, IH);
    assertClose(objPos.x, lengthPx('calc(10px + 5%)', FREE_X, adapter), 'objPos.x');
    assertClose(objPos.y, lengthPx('25%', FREE_Y, adapter), 'objPos.y');
    assert.deepEqual(objPos, { x: 19, y: 30 });

    const edgeObj = resolveObjectPositionOffsets({ x: 'left 12px', y: 'bottom 10%' }, CW, CH, IW, IH);
    assert.deepEqual(edgeObj, { x: 12, y: FREE_Y - lengthPx('10%', FREE_Y, adapter) });
  });
  assert.ok(lengthCounts[LENGTH_EXPORT] > 0, `component path parseLength spy > 0, got ${lengthCounts[LENGTH_EXPORT]}`);
  assert.equal(lengthCounts[POSITION_EXPORT], 0, 'component { x, y } path does not call whole-string position parse');
});

test('M565 unbound fail-closed: null provider and provider returning null both throw ValueCoreAdapterError', () => {
  const validAndInvalid = ['center', 'right 10px bottom 20%', '25% 10px', 'bogus', ['left', 'top'], { x: '10px', y: '20px' }];
  for (const unbound of [null, () => null]) {
    withProvider(unbound, () => {
      for (const input of validAndInvalid) {
        assert.throws(
          () => resolveObjectPositionOffsets(input, CW, CH, IW, IH),
          isUnboundFault,
          `unbound resolveObjectPositionOffsets(${JSON.stringify(input)}) must throw ValueCoreAdapterError`,
        );
        assert.throws(
          () => resolveObjectFitConcrete({
            fit: 'none',
            position: input,
            contentRect: { x: 0, y: 0, w: CW, h: CH },
            natural: { width: IW, height: IH },
          }),
          isUnboundFault,
          'unbound resolveObjectFitConcrete with explicit position must throw ValueCoreAdapterError',
        );
      }
    });
  }

  // Unbound non-position calls in image-resources that never touch the helpers stay unaffected.
  withProvider(null, () => {
    assert.equal(imageResources.normalizeObjectFitKeyword('cover'), 'cover');
    assert.deepEqual(imageResources.normalizeImageDescriptors(null), []);
    assert.deepEqual(imageResources.resolveObjectPositionOffsets(42, CW, CH, IW, IH), CENTER);
    assert.deepEqual(imageResources.resolveObjectPositionOffsets(null, CW, CH, IW, IH), CENTER);
    assert.deepEqual(imageResources.resolveObjectPositionOffsets(undefined, CW, CH, IW, IH), CENTER);
  });
});

test('M565 fault injection: status 11 + air_style_value_error_code 11 propagates ValueCoreAdapterError', () => {
  const posFaultAdapter = createValueCoreAdapter({
    exports: makeFaultExports(POSITION_EXPORT, 11),
    memory: realExports.memory,
  });
  withProvider(posFaultAdapter, () => {
    assert.throws(() => resolveObjectPositionOffsets('center', CW, CH, IW, IH), isOobFault);
    assert.throws(() => resolveObjectPositionOffsets('right 10px bottom 20%', CW, CH, IW, IH), isOobFault);
    assert.throws(() => resolveObjectPositionOffsets(['left', 'top'], CW, CH, IW, IH), isOobFault);
    assert.throws(
      () => resolveObjectFitConcrete({
        fit: 'cover',
        position: 'center',
        contentRect: { x: 0, y: 0, w: CW, h: CH },
        natural: { width: IW, height: IH },
      }),
      isOobFault,
    );
    // Component { x, y } path never calls parseBackgroundPosition — still works.
    assert.deepEqual(resolveObjectPositionOffsets({ x: '10px', y: '20px' }, CW, CH, IW, IH), { x: 10, y: 20 });
  });

  const lenFaultAdapter = createValueCoreAdapter({
    exports: makeFaultExports(LENGTH_EXPORT, 11),
    memory: realExports.memory,
  });
  withProvider(lenFaultAdapter, () => {
    assert.throws(() => resolveObjectPositionOffsets('25% 10px', CW, CH, IW, IH), isOobFault);
    assert.throws(() => resolveObjectPositionOffsets({ x: '10px', y: '25%' }, CW, CH, IW, IH), isOobFault);
    assert.throws(() => resolveObjectPositionOffsets({ x: 'left 12px', y: 'top' }, CW, CH, IW, IH), isOobFault);
    assert.throws(() => resolveObjectPositionOffsets('right 10px bottom 20%', CW, CH, IW, IH), isOobFault);
    assert.throws(
      () => resolveObjectFitConcrete({
        fit: 'contain',
        position: { x: '10px', y: '20px' },
        contentRect: { x: 0, y: 0, w: CW, h: CH },
        natural: { width: IW, height: IH },
      }),
      isOobFault,
    );
    // Keyword-only position reaches canonical keywords without parseLength.
    assert.deepEqual(resolveObjectPositionOffsets('center', CW, CH, IW, IH), CENTER);
  });
});

test('M565 provider restored to pre-test value', () => {
  assert.equal(getValueCoreAdapterProvider(), INITIAL_PROVIDER);
});
