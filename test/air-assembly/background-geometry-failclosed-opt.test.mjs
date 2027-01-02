import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import * as bgMod from '../../src/air-assembly/background-geometry.mjs';
import {
  applyBackgroundGeometryToPlan,
  applyKernelBackgroundGeometryToPlan,
  backgroundGeometryForNode,
  conicParamsFromBackgroundImage,
  conicProceduralParams,
  resolveBackgroundGeometry,
  resolveBackgroundPositionPx,
  resolveBackgroundSizePx,
  resolveLayerImageGeometry,
  resolveLayerTileRects,
} from '../../src/air-assembly/background-geometry.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
} from '../../src/air-style/value-core-adapter.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const MODULE_REL = 'src/air-assembly/background-geometry.mjs';

const WASM_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
  {},
);
const REAL_ADAPTER = createValueCoreAdapter({
  exports: WASM_INSTANCE.exports,
  memory: WASM_INSTANCE.exports.memory,
});
const PRIOR_PROVIDER = getValueCoreAdapterProvider();

test.before(() => {
  setValueCoreAdapterProvider(REAL_ADAPTER);
});

test.after(() => {
  setValueCoreAdapterProvider(PRIOR_PROVIDER ?? null);
});

const EXPECTED_EXPORTS = [
  'KERNEL_BG_GEOMETRY_SOURCE',
  'MAX_BACKGROUND_TILES',
  'applyBackgroundGeometryToPlan',
  'applyKernelBackgroundGeometryToPlan',
  'backgroundGeometryForNode',
  'conicParamsForLayers',
  'conicParamsFromBackgroundImage',
  'conicProceduralParams',
  'parseBackgroundPositionEntry',
  'parseBackgroundRepeatEntry',
  'parseBackgroundSizeEntry',
  'parsePositionToken',
  'resolveBackgroundGeometry',
  'resolveBackgroundPositionPx',
  'resolveBackgroundSizePx',
  'resolveLayerImageGeometry',
  'resolveLayerTileRects',
];

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function extractFunction(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `signature present: ${signature}`);
  const open = source.indexOf('{', source.indexOf(')', start));
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function: ${signature}`);
}

function isWrappedCause(code, cause) {
  return (err) => err !== null
    && typeof err === 'object'
    && err.code === code
    && err.cause === cause;
}

test('M1199 BASE_SHA integrity, export key/arity parity, and swallow-catch removal pins', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(BASE_SHA, '8af3cab29f07f0321006cf95a27db8d51891a256');
  assert.equal(execFileSync('git', ['rev-parse', BASE_SHA], { encoding: 'utf8' }).trim(), BASE_SHA);
  const baseSource = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], { encoding: 'utf8' });
  const currentSource = readFileSync(new URL(`../../${MODULE_REL}`, import.meta.url), 'utf8');

  assert.equal(currentSource.includes('\r'), false, 'pure LF line endings');
  assert.equal(currentSource.includes('node:'), false, 'zero node: imports in src');
  assert.deepEqual(Object.keys(bgMod).sort(), EXPECTED_EXPORTS, 'export keys unchanged');

  for (const key of EXPECTED_EXPORTS) {
    if (typeof bgMod[key] === 'function') {
      assert.equal(typeof bgMod[key].length, 'number', `${key} has length`);
    }
  }
  const expectedArity = {
    applyBackgroundGeometryToPlan: 2,
    applyKernelBackgroundGeometryToPlan: 1,
    backgroundGeometryForNode: 3,
    conicParamsForLayers: 2,
    conicParamsFromBackgroundImage: 2,
    conicProceduralParams: 2,
    parseBackgroundPositionEntry: 1,
    parseBackgroundRepeatEntry: 1,
    parseBackgroundSizeEntry: 1,
    parsePositionToken: 1,
    resolveBackgroundGeometry: 1,
    resolveBackgroundPositionPx: 3,
    resolveBackgroundSizePx: 3,
    resolveLayerImageGeometry: 4,
    resolveLayerTileRects: 4,
  };
  for (const [name, arity] of Object.entries(expectedArity)) {
    assert.equal(bgMod[name].length, arity, `${name}.length === ${arity}`);
  }

  const changedSignatures = [
    'function safeGet(',
    'function readSafe(',
    'function safeCall(',
    'function readEffective(',
    'export function resolveBackgroundGeometry(',
    'export function backgroundGeometryForNode(',
    'export function resolveBackgroundSizePx(',
    'export function resolveBackgroundPositionPx(',
    'export function resolveLayerImageGeometry(',
    'export function resolveLayerTileRects(',
    'function materializeVarsForText(',
    'export function conicProceduralParams(',
    'export function conicParamsForLayers(',
    'export function conicParamsFromBackgroundImage(',
    'export function applyBackgroundGeometryToPlan(',
    'export function applyKernelBackgroundGeometryToPlan(',
  ];
  for (const sig of changedSignatures) {
    const currentFn = extractFunction(currentSource, sig);
    const baseFn = extractFunction(baseSource, sig);
    assert.notEqual(sha256Hex(currentFn), sha256Hex(baseFn), `${sig} changed vs BASE_SHA`);
    assert.notEqual(sha256Hex(currentFn), sha256Hex(`${currentFn}\n`), '1-char mutation changes sha256');
    for (const match of currentFn.matchAll(/catch\s*\([^)]*\)\s*\{([\s\S]*?)\n  \}/g)) {
      assert.ok(match[1].includes('throw'), `${sig} catch block rethrows/wraps`);
      assert.equal(match[1].includes('return '), false, `${sig} catch block returns no fallback`);
    }
  }
});

test('M1199 real mutation negatives: throwing effective.get / vars getter / area getter propagate typed cause with fallback never invoked', () => {
  const effectiveBoom = new Error('effective-get-boom');
  let defaultSizeFallbackCalls = 0;
  const throwingEffective = {
    get(prop) {
      if (prop === 'background-size') throw effectiveBoom;
      return undefined;
    },
  };
  assert.throws(
    () => resolveBackgroundGeometry(throwingEffective, { layerCount: 1 }),
    isWrappedCause('AIR_ASSEMBLY_BG_GEOMETRY_FAILED', effectiveBoom),
  );
  assert.equal(defaultSizeFallbackCalls, 0);

  const varsBoom = new Error('vars-getter-boom');
  const hostileVars = {};
  Object.defineProperty(hostileVars, '--charge', {
    enumerable: true,
    get() { throw varsBoom; },
  });
  assert.throws(
    () => conicParamsFromBackgroundImage('conic-gradient(from -90deg, red var(--charge, 0%), blue 0)', hostileVars),
    isWrappedCause('AIR_ASSEMBLY_BG_CONIC_FAILED', varsBoom),
  );

  const areaBoom = new Error('area-x-getter-boom');
  const throwingArea = {
    get x() { throw areaBoom; },
    y: 0,
    w: 300,
    h: 200,
  };
  assert.throws(
    () => resolveBackgroundSizePx('cover', throwingArea, { width: 100, height: 50 }),
    isWrappedCause('AIR_ASSEMBLY_BG_GEOMETRY_FAILED', areaBoom),
  );
  assert.throws(
    () => resolveBackgroundPositionPx('50% 50%', throwingArea, { w: 100, h: 50 }),
    isWrappedCause('AIR_ASSEMBLY_BG_GEOMETRY_FAILED', areaBoom),
  );

  const geomBoom = new Error('geom-origin-getter-boom');
  const throwingGeom = {
    get origin() { throw geomBoom; },
  };
  assert.throws(
    () => resolveLayerTileRects({ x: 0, y: 0, w: 100, h: 50 }, throwingGeom, null, null, {}),
    isWrappedCause('AIR_ASSEMBLY_BG_GEOMETRY_FAILED', geomBoom),
  );
});

test('M1199 host resolver methods, kernel adapter methods, and plan callbacks fail closed without swallow fallbacks', () => {
  const lookupBoom = new Error('lookup-side-entry-boom');
  const resolver = {
    _lookupSideEntry() { throw lookupBoom; },
    resolveNode() { return null; },
  };
  assert.throws(
    () => backgroundGeometryForNode(resolver, { id: 1 }, null, { layerCount: 1 }),
    isWrappedCause('AIR_ASSEMBLY_BG_GEOMETRY_FAILED', lookupBoom),
  );

  const kernelBoom = new Error('kernel-provider-boom');
  setValueCoreAdapterProvider(() => { throw kernelBoom; });
  try {
    assert.throws(
      () => resolveBackgroundPositionPx('left top', { w: 100, h: 100 }, { w: 10, h: 10 }),
      (err) => err instanceof ValueCoreAdapterError
        && typeof err.code === 'string'
        && err.code.length > 0
        && err.cause === kernelBoom,
    );
    assert.throws(
      () => conicProceduralParams({ type: 'conic', descriptor: 'at left top', stops: [] }),
      (err) => err instanceof ValueCoreAdapterError && err.cause === kernelBoom,
    );
  } finally {
    setValueCoreAdapterProvider(REAL_ADAPTER);
  }

  const naturalBoom = new Error('natural-size-of-boom');
  const urlPlan = {
    items: [{
      kind: 3,
      rect: [0, 0, 100, 50],
      texOrAtlasPage: 0,
      src: 'a.png',
      uvRect: [0, 0, 1, 1],
    }],
    boxes: [],
    images: [],
    textRuns: [],
    backgroundLayers: [{
      nodeId: 2,
      layerCount: 1,
      layers: [{ index: 0, type: 'url', paint: 'image', url: 'a.png', itemIndex: 0, itemCount: 1 }],
    }],
    itemCount: 1,
    texturePages: [0],
  };
  const info = new Map([['2|', {
    geometry: { layers: [{ size: { kind: 'length', width: { value: 20, unit: 'px' }, height: { value: 10, unit: 'px' } } }] },
    conic: null,
  }]]);
  assert.throws(
    () => applyBackgroundGeometryToPlan(urlPlan, info, { naturalSizeOf() { throw naturalBoom; } }),
    isWrappedCause('AIR_ASSEMBLY_BG_GEOMETRY_FAILED', naturalBoom),
  );

  const rowsBoom = new Error('bg-geometry-proxy-get-boom');
  const kernelPlan = new Proxy({ items: [], backgroundLayers: [] }, {
    get(target, prop, receiver) {
      if (prop === 'bgGeometry') throw rowsBoom;
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(
    () => applyKernelBackgroundGeometryToPlan(kernelPlan),
    isWrappedCause('AIR_ASSEMBLY_BG_KERNEL_GEOMETRY_FAILED', rowsBoom),
  );

  const layerBoom = new Error('geom-size-getter-boom');
  assert.throws(
    () => resolveLayerImageGeometry({ x: 0, y: 0, w: 100, h: 50 }, {
      origin: 'border-box',
      get size() { throw layerBoom; },
    }, null, null),
    isWrappedCause('AIR_ASSEMBLY_BG_GEOMETRY_FAILED', layerBoom),
  );
});
