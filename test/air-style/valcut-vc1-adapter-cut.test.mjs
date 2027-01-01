/**
 * M160 VALCUT VC1: table-style, transform-percent and style-record-v2-emit
 * evaluate exclusively through the bound value core adapter (real unified core
 * `crates/audit-core/dist/audit_core.wasm`), with zero JS value parser imports
 * and no JS fallback: an unbound adapter fails closed with a typed
 * `ValueCoreAdapterError`.
 *
 * Every expected value below is a handwritten literal derived from the CSS
 * spec / documented fold algebra, never copied from a retired JS parser as an
 * oracle.
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  TABLE_STYLE_INITIAL,
  buildTableStyle,
  isValidTableStyleValue,
  parseBorderSpacing,
  parseCaptionSide,
  parseTableLayout,
} from '../../src/air-style/table-style.mjs';
import {
  cleanMatrix,
  parseLengthMemo,
  parseTransformLength,
  parseTransformTranslateParts,
  resolveTransformPercentMatrix,
} from '../../src/air-style/transform-percent.mjs';
import {
  buildStyleRecordV2FromComputed,
  createComputedFieldBag,
  createStyleRecordV2EmitContext,
  extrasRev2FromEffective,
} from '../../src/air-style/style-record-v2-emit.mjs';
import { STYLE_V2_SIDE_REF } from '../../src/air-contracts/style-record-v2.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const wasmModule = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));
const wasmInstance = new WebAssembly.Instance(wasmModule, {});
const adapter = createValueCoreAdapter({
  exports: wasmInstance.exports,
  memory: wasmInstance.exports.memory,
});

const initialProvider = getValueCoreAdapterProvider();
before(() => {
  setValueCoreAdapterProvider(() => adapter);
});
after(() => {
  setValueCoreAdapterProvider(initialProvider);
});

function assertClose(actual, expected, label, eps = 1e-9) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label}: expected ${actual} to be within ${eps} of ${expected}`,
  );
}

test('M160 scope src files match exact kernel import allowlists and no node: builtins', () => {
  const allowedImportsByFile = new Map([
    ['src/air-style/table-style.mjs', new Set([
      './value-core-adapter.mjs',
      './value-tokenize.mjs',
    ])],
    ['src/air-style/transform-percent.mjs', new Set([
      './value-core-adapter.mjs',
    ])],
    ['src/air-style/style-record-v2-emit.mjs', new Set([
      '../air-contracts/style-contract.mjs',
      '../air-contracts/style-record-v2.mjs',
      '../air-contracts/style-side-tables-core.mjs',
      './value-core-adapter.mjs',
      './value-tokenize.mjs',
    ])],
  ]);
  for (const [rel, allowedImports] of allowedImportsByFile) {
    const source = readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
    const specifiers = [...source.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((match) => match[1]);
    assert.ok(specifiers.length > 0, `${rel} has imports`);
    for (const spec of specifiers) {
      assert.equal(allowedImports.has(spec), true, `${rel} import ${spec} is allowlisted`);
    }
    assert.deepEqual(specifiers.slice().sort(), [...allowedImports].sort(), `${rel} imports match the exact kernel allowlist`);
    assert.equal(allowedImports.has('./evil-external-value-parser.mjs'), false, `${rel} allowlist rejects an unknown parser specifier`);
    assert.equal(source.includes('\r'), false, `${rel} must use LF endings`);
    assert.equal(source.includes('node:'), false, `${rel} must not import node: builtins`);
  }
});

test('table-style evaluates lengths and calc through the bound adapter', () => {
  // Literal grammar checks.
  assert.deepEqual(parseBorderSpacing('2px 4px'), ['2px', '4px']);
  assert.deepEqual(parseBorderSpacing('calc(2px + 3px)'), ['calc(2px + 3px)']);
  assert.equal(parseBorderSpacing('50%'), null);
  assert.equal(parseBorderSpacing('calc(50% + 2px)'), null);
  // Context-sensitive calc sign: 1em - 20px at 16px font is -4px (negative).
  const ctx = { parentFontSize: 16, rootFontSize: 16, viewport: { width: 1000, height: 800 }, percentBase: 1000 };
  assert.equal(parseBorderSpacing('calc(1em - 20px)', ctx), null);
  assert.deepEqual(parseBorderSpacing('calc(1em + 20px)', ctx), ['calc(1em + 20px)']);
  // Without a context the expression is only rejected when provably negative.
  assert.deepEqual(parseBorderSpacing('calc(1em - 20px)'), ['calc(1em - 20px)']);
  assert.equal(parseBorderSpacing('calc(-2px)'), null);
  assert.equal(isValidTableStyleValue('border-spacing', 'calc(1em - 20px)', ctx), false);
  assert.equal(isValidTableStyleValue('border-spacing', 'calc(1em + 20px)', ctx), true);
});

test('table-style keyword parsers and side-record builder keep their contract', () => {
  assert.equal(parseTableLayout(' FIXED '), 'fixed');
  assert.equal(parseCaptionSide('BLOCK-START'), 'block-start');
  const effective = new Map([
    ['border-spacing', '2px 4px'],
    ['table-layout', 'fixed'],
  ]);
  assert.deepEqual(buildTableStyle(effective, new Set(['border-spacing', 'table-layout']), {
    parentFontSize: 16,
    rootFontSize: 16,
    viewport: { width: 1000, height: 800 },
    percentBase: 1000,
  }), {
    tableLayout: 'fixed',
    borderCollapse: TABLE_STYLE_INITIAL.borderCollapse,
    borderSpacing: '2px 4px',
    captionSide: TABLE_STYLE_INITIAL.captionSide,
    emptyCells: TABLE_STYLE_INITIAL.emptyCells,
  });
});

test('transform-percent parses and resolves lengths through the bound adapter', () => {
  // parseLengthMemo: 50% is { value: 50, unit: '%' }; 'auto' is auto; '10' is invalid.
  assert.deepEqual(parseLengthMemo('50%'), { value: 50, unit: '%' });
  assert.deepEqual(parseLengthMemo('auto'), { value: 0, unit: 'auto' });
  assert.equal(parseLengthMemo('10'), null);
  assert.equal(parseLengthMemo(null), null);
  // parseTransformLength: 1em at 16px = 16px; 50% of 1000 = 500px; 0 = 0.
  assert.equal(parseTransformLength('1em', 16, 16, { width: 1000, height: 800 }, 1000), 16);
  assert.equal(parseTransformLength('50%', 16, 16, { width: 1000, height: 800 }, 1000), 500);
  assert.equal(parseTransformLength('0', 16, 16, { width: 1000, height: 800 }, 1000), 0);
  assert.equal(parseTransformLength('auto', 16, 16, { width: 1000, height: 800 }, 1000), null);
  // translate parts: calc(50% - 10px) -> abs -10, pct 50.
  assert.deepEqual(parseTransformTranslateParts('calc(50% - 10px)', 16, 16, { width: 1000, height: 800 }), {
    abs: -10,
    pct: 50,
  });
  // min(50%, 120px) branches on the percent base -> null parts.
  assert.equal(parseTransformTranslateParts('min(50%, 120px)', 16, 16, { width: 1000, height: 800 }), null);
  // cleanMatrix snaps sub-1e-12 values to 0.
  assert.deepEqual(cleanMatrix([1e-13, -1e-14, 2, 3, 4, 5]), [0, 0, 2, 3, 4, 5]);
});

test('resolveTransformPercentMatrix folds coefficients against the element box', () => {
  assert.deepEqual(
    resolveTransformPercentMatrix({ matrix: [1, 0, 0, 1, 0, 0], pctW: [50, 0], pctH: [0, 25] }, 200, 100),
    [1, 0, 0, 1, 100, 25],
  );
  assert.deepEqual(
    resolveTransformPercentMatrix({ matrix: [1, 0, 0, 1, 10, 20], pctW: [50, -20], pctH: [0, 25] }, 200, 100),
    [1, 0, 0, 1, 110, 5],
  );
  assert.deepEqual(
    resolveTransformPercentMatrix({ matrix: [1, 0, 0, 1, 5, 6], pctX: 50, pctY: 25 }, 200, 100),
    [1, 0, 0, 1, 105, 31],
  );
  assert.equal(resolveTransformPercentMatrix(null, 200, 100), null);
});

test('style-record-v2-emit resolves gradient, background and calc math via the adapter', () => {
  const context = createStyleRecordV2EmitContext({ viewport: { width: 1000, height: 800 } });
  const bag = createComputedFieldBag();
  bag.fontSize = 16;
  bag.rootFontSize = 16;
  bag.background = {
    size: '50% auto',
    position: 'right 10% bottom',
    repeat: 'no-repeat',
    clip: 'border-box',
    origin: 'padding-box',
    attachment: 'scroll',
  };
  bag.backgroundLayers = [
    {
      type: 'gradient',
      gradient: {
        type: 'linear',
        angle: 90,
        stops: [
          { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
          { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
        ],
      },
    },
  ];
  bag.computedBox = { relevant: true, backgroundClip: 'border-box', objectFit: 'fill', objectPosition: '50% 50%' };
  bag.extrasRev2 = {
    mixBlendMode: 'multiply',
    isolation: 'isolate',
    textDecoration: 'underline',
    radiusCorners: ['4px', '4px', '4px', '4px'],
    backgroundClip: 'border-box',
  };
  const words = buildStyleRecordV2FromComputed(bag, context);
  assert.ok(words instanceof Uint32Array);
  assert.equal(words.length, 128);
  const layersRef = words[STYLE_V2_SIDE_REF.backgroundLayersId];
  assert.ok(layersRef > 0, 'backgroundLayers side row emitted');
  const row = context.tables.backgroundLayers[layersRef - 1];
  assert.equal(row.layers.length, 1);
  const layer = row.layers[0];
  // background-size "50% auto" -> explicit, sizeX 50% (unit percent code), sizeY auto keyword.
  assert.equal(layer.sizeX.value, 50);
  // background-position "right 10% bottom" -> edge+offset x=right 10%, y=bottom 0.
  assert.equal(layer.positionX.value, 10);
  assert.equal(layer.positionY.value, 0);
  // Gradient side row interned for the linear gradient layer.
  const gradients = context.tables.gradients;
  assert.equal(gradients.length, 1);
  assert.equal(gradients[0].angle.value, 90);
  assert.equal(gradients[0].stops.length, 2);
  // extrasRev2 packing stayed on the pure path.
  const extras = extrasRev2FromEffective(new Map([['background-clip', 'text']]));
  assert.equal(extras.backgroundClip, 'text');
});

test('adapter-unbound fails closed with ValueCoreAdapterError on every scope module', () => {
  setValueCoreAdapterProvider(null);
  try {
    assert.throws(
      () => parseBorderSpacing('2px'),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS
        && error.details.operation === 'parseLength'
        && error.details.reason === 'adapter-unbound',
    );
    assert.throws(
      () => parseLengthMemo('2px'),
      (error) => error instanceof ValueCoreAdapterError
        && error.details.operation === 'parseLength',
    );
    assert.throws(
      () => parseTransformLength('2em', 16, 16, { width: 100, height: 100 }, 100),
      (error) => error instanceof ValueCoreAdapterError
        && error.details.operation === 'parseLength',
    );
    const context = createStyleRecordV2EmitContext({ viewport: { width: 100, height: 100 } });
    const bag = createComputedFieldBag();
    bag.background = { size: 'cover', position: 'center', repeat: 'repeat', clip: 'border-box', origin: 'padding-box', attachment: 'scroll' };
    bag.computedBox = { relevant: true, backgroundClip: 'border-box', objectFit: 'fill', objectPosition: '50% 50%' };
    bag.backgroundLayers = [
      {
        type: 'gradient',
        gradient: {
          type: 'linear',
          angle: 0,
          stops: [
            { color: { r: 0, g: 0, b: 0, a: 1 }, position: 0 },
            { color: { r: 1, g: 1, b: 1, a: 1 }, position: 1 },
          ],
        },
      },
    ];
    assert.throws(
      () => buildStyleRecordV2FromComputed(bag, context),
      (error) => error instanceof ValueCoreAdapterError
        && error.details.reason === 'adapter-unbound',
    );
  } finally {
    setValueCoreAdapterProvider(() => adapter);
  }
});

test('adapter unbound error is not swallowed into null (no blind catch)', () => {
  // parseBorderSpacing must propagate kernel/adapter faults, not degrade to null.
  setValueCoreAdapterProvider(null);
  try {
    assert.throws(() => parseBorderSpacing('2px 4px'), ValueCoreAdapterError);
    assert.throws(() => parseBorderSpacing('calc(1em + 2px)'), ValueCoreAdapterError);
  } finally {
    setValueCoreAdapterProvider(() => adapter);
  }
  assert.deepEqual(parseBorderSpacing('2px 4px'), ['2px', '4px']);
});
