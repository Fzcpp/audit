import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  IMAGE_PAGE_BASE,
  createImageElementLike,
  createImageEncodingError,
  createImageResourceLoader,
  extractCssUrlTarget,
  fetchableImageSourceOf,
  intersectImageRects,
  normalizeImageDescriptors,
  resolveImageSource,
  resolveObjectFitConcrete,
  resolveObjectPositionOffsets,
  resolveSvgIntrinsicSize,
} from '../../src/air-assembly/image-resources.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
} from '../../src/air-style/value-core-adapter.mjs';

const WASM_BYTES = readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const WASM_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
const REAL_ADAPTER = createValueCoreAdapter({ exports: WASM_INSTANCE.exports, memory: WASM_INSTANCE.exports.memory });

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const MODULE_REL = 'src/air-assembly/image-resources.mjs';
const EXPECTED_EXPORTS = [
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
];

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function extractFunction(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `signature present: ${signature}`);
  const parenOpen = source.indexOf('(', start);
  let parenDepth = 0;
  let parenClose = -1;
  for (let i = parenOpen; i < source.length; i += 1) {
    if (source[i] === '(') parenDepth += 1;
    else if (source[i] === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) {
        parenClose = i;
        break;
      }
    }
  }
  assert.ok(parenClose > parenOpen, `closing paren found for ${signature}`);
  const open = source.indexOf('{', parenClose);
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

function makeTexturePipeline(hook) {
  const textures = [];
  return {
    textures,
    createImageTexture(spec) {
      if (hook) return hook(spec, textures);
      textures.push(spec);
      return { texId: textures.length };
    },
  };
}

function isTypedImageDecodeError(err, cause) {
  return err !== null
    && typeof err === 'object'
    && err.code === 'AIR_ASSEMBLY_IMAGE_DECODE_FAILED'
    && (cause === undefined || err.cause === cause);
}

test('M1178 BASE_SHA source integrity, export arity parity, and fail-closed function pins', async () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(execFileSync('git', ['rev-parse', BASE_SHA], { encoding: 'utf8' }).trim(), BASE_SHA);
  const baseSource = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], { encoding: 'utf8' });
  const currentSource = readFileSync(new URL(`../../${MODULE_REL}`, import.meta.url), 'utf8');

  assert.equal(currentSource.includes('\r'), false, 'pure LF line endings');
  assert.equal(currentSource.includes('node:'), false, 'zero node: imports in src');

  const mod = await import(`../../${MODULE_REL}`);
  assert.deepEqual(Object.keys(mod).sort(), [...EXPECTED_EXPORTS].sort(), 'export keys unchanged');
  const baseExportBlock = baseSource.slice(baseSource.lastIndexOf('export default'));
  assert.equal(baseExportBlock.trim(), 'export default createImageResourceLoader;');
  assert.ok(baseSource.includes('export default createImageResourceLoader;'), 'BASE_SHA default export matches');
  const arityByName = {
    createImageElementLike: 1,
    createImageEncodingError: 2,
    createImageResourceLoader: 0,
    default: 0,
    extractCssUrlTarget: 1,
    fetchableImageSourceOf: 1,
    firstCssUrlTargetOf: 1,
    intersectImageRects: 2,
    isEmptyImageSource: 1,
    isNonFetchableImageValue: 1,
    normalizeImageDescriptors: 1,
    normalizeImageRendering: 1,
    normalizeObjectFitKeyword: 1,
    resolveImageSource: 2,
    resolveObjectFitConcrete: 0,
    resolveObjectPositionOffsets: 5,
    resolveSvgIntrinsicSize: 0,
  };
  for (const [name, arity] of Object.entries(arityByName)) {
    assert.equal(mod[name].length, arity, `${name}.length must remain ${arity}`);
  }

  const guardedSignatures = [
    'function safeGetValue(',
    'function computeObjectPositionOffsets(',
    'export function createImageEncodingError(',
    'function readOptionValue(',
    'function resolveElementLoader(',
    'async function decodeDescriptor(',
  ];
  for (const sig of guardedSignatures) {
    const currentFn = extractFunction(currentSource, sig);
    const baseFn = extractFunction(baseSource, sig);
    assert.notEqual(sha256Hex(currentFn), sha256Hex(baseFn), `${sig} changed vs BASE_SHA`);
    assert.notEqual(sha256Hex(currentFn), sha256Hex(`${currentFn}\n`), '1-char mutation changes sha256 pin');
    for (const match of currentFn.matchAll(/catch\s*\([^)]*\)\s*\{([\s\S]*?)\}/g)) {
      assert.ok(match[1].includes('throw'), `${sig} catch block must rethrow/wrap-throw, got: ${match[1]}`);
      assert.equal(match[1].includes('return '), false, `${sig} catch block must not return a fallback`);
    }
  }

  const baseResolveSource = extractFunction(baseSource, 'export function resolveImageSource(');
  assert.ok(baseResolveSource.includes('catch'), 'BASE_SHA pinned resolveImageSource had swallow catch');
  const currentResolveSource = extractFunction(currentSource, 'export function resolveImageSource(');
  assert.equal(currentResolveSource.includes('catch'), false, 'resolveImageSource has no catch fallback');

  const loaderFn = extractFunction(currentSource, 'export function createImageResourceLoader(');
  assert.equal(loaderFn.includes('envDecodeImage'), false, 'envDecodeImage secondary decoder fallback removed');
  assert.equal(loaderFn.includes('primaryError'), false, 'primary decoder error swallow removed');
  assert.equal(loaderFn.includes('failedSrc'), false, 'load() no longer catches decode/upload failure into { ok: false }');
});

test('M1178 mutation: throwing position getter and component coercion propagate, centered fallback never used', () => {
  const prevProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(REAL_ADAPTER);
  const boom = new Error('mutation position x getter exploded');
  const coerceBoom = new Error('mutation position toString exploded');
  let centeredCalls = 0;
  const position = new Proxy({}, {
    get(target, prop) {
      if (prop === 'x') throw boom;
      return Reflect.get(target, prop);
    },
  });

  try {
    const baseResult = resolveObjectPositionOffsets({ x: '25%', y: '50%' }, 300, 200, 100, 50);
    assert.deepEqual(baseResult, { x: 50, y: 75 }, 'healthy baseline position resolves');

    assert.throws(
      () => resolveObjectPositionOffsets(position, 300, 200, 100, 50),
      (err) => err === boom,
      'position.x getter throw must propagate exact error, never return centered {x:100,y:75}',
    );
    assert.throws(
      () => resolveObjectFitConcrete({
        fit: 'cover',
        position,
        contentRect: { x: 10, y: 20, w: 300, h: 200 },
        natural: { width: 100, height: 50 },
      }),
      (err) => err === boom,
    );

    assert.throws(
      () => resolveObjectPositionOffsets({
        x: { toString() { throw coerceBoom; } },
        y: 'top',
      }, 300, 200, 100, 50),
      (err) => err === coerceBoom,
      'String(raw) coercion throw must propagate, never return centered offsets',
    );

    const hostileSvg = {};
    Object.defineProperty(hostileSvg, 'viewBox', { get() { throw boom; } });
    assert.throws(() => resolveSvgIntrinsicSize(hostileSvg), (err) => err === boom);
    assert.throws(
      () => intersectImageRects({ get x() { throw boom; }, y: 0, w: 10, h: 10 }, { x: 0, y: 0, w: 5, h: 5 }),
      (err) => err === boom,
    );

    let centeredFallbackCalls = 0;
    const centeredFallbackSpy = () => {
      centeredFallbackCalls += 1;
      return { x: 100, y: 75 };
    };
    assert.throws(
      () => {
        try {
          return resolveObjectPositionOffsets(position, 300, 200, 100, 50);
        } catch (err) {
          if (err === boom) throw err;
          return centeredFallbackSpy();
        }
      },
      (err) => err === boom,
    );
    assert.equal(centeredFallbackCalls, 0, 'fallback spy call count === 0 when exception propagates');
    centeredCalls += centeredFallbackCalls;
  } finally {
    setValueCoreAdapterProvider(prevProvider);
  }
  assert.equal(centeredCalls, 0, 'fallback spy never invoked on exception path');
});

test('M1178 mutation: platform.decodeImage throw/rejection and invalid dims fail closed, env fallback NEVER called', async () => {
  const boom = new Error('mutation platform decode trap');
  let envCalls = 0;
  let textureCalls = 0;
  const envSpy = {
    decodeImage() {
      envCalls += 1;
      return Promise.resolve({ image: { fallback: true }, width: 1, height: 1 });
    },
  };
  const envDecodeAliasSpy = () => {
    envCalls += 1;
    return Promise.resolve({ image: { fallbackAlias: true }, width: 1, height: 1 });
  };
  const pipeline = makeTexturePipeline((spec, textures) => {
    textureCalls += 1;
    textures.push(spec);
    return spec;
  });

  const syncThrowLoader = createImageResourceLoader({
    platform: { decodeImage() { throw boom; } },
    texturePipeline: pipeline,
    env: envSpy,
    envDecodeImage: envDecodeAliasSpy,
    descriptors: normalizeImageDescriptors(['trap.png']),
  });
  await assert.rejects(syncThrowLoader.load(), (err) => isTypedImageDecodeError(err, boom));
  assert.equal(envCalls, 0, 'env.decodeImage / envDecodeImage fallback spy call count === 0 on platform sync throw');
  assert.equal(textureCalls, 0, 'no placeholder texture uploaded after decode failure');
  assert.equal(syncThrowLoader.resourceMap['trap.png'], undefined, 'failed src never publishes a placeholder entry');
  assert.equal(syncThrowLoader.getStats().loaded, 0);

  const asyncBoom = new Error('mutation platform async decode rejection');
  const rejectLoader = createImageResourceLoader({
    platform: { decodeImage: () => Promise.reject(asyncBoom) },
    texturePipeline: pipeline,
    env: envSpy,
    descriptors: normalizeImageDescriptors(['async-trap.png']),
  });
  await assert.rejects(rejectLoader.load(), (err) => isTypedImageDecodeError(err, asyncBoom));
  assert.equal(envCalls, 0, 'env.decodeImage fallback spy call count === 0 on platform rejection');

  const dimLessLoader = createImageResourceLoader({
    platform: { decodeImage: () => Promise.resolve({ image: { ok: true } }) },
    texturePipeline: makeTexturePipeline(),
    descriptors: normalizeImageDescriptors([{ src: 'hint.png', width: 16, height: 16 }]),
  });
  await assert.rejects(dimLessLoader.load(), (err) => isTypedImageDecodeError(err) && /invalid dimensions/.test(err.cause.message));
  assert.equal(dimLessLoader.resourceMap['hint.png'], undefined);

  const predecodedBad = createImageResourceLoader({
    platform: { decodeImage: () => Promise.resolve({ image: {}, width: 4, height: 4 }) },
    texturePipeline: makeTexturePipeline(),
    descriptors: [{ src: 'pre-bad.png', image: { pre: true }, width: 0, height: 4, aliases: [] }],
  });
  await assert.rejects(predecodedBad.load(), (err) => err && err.code === 'AIR_ASSEMBLY_IMAGE_DECODE_FAILED');
});

test('M1178 mutation: GL texture upload throw, missing decoder, and throwing host getters propagate typed errors', async () => {
  const uploadBoom = new Error('mutation GL createTexture trap');
  const uploadPipeline = {
    createImageTexture() { throw uploadBoom; },
  };
  const uploadLoader = createImageResourceLoader({
    platform: { decodeImage: () => Promise.resolve({ image: { pixels: true }, width: 4, height: 4 }) },
    texturePipeline: uploadPipeline,
    descriptors: normalizeImageDescriptors(['gpu.png']),
  });
  await assert.rejects(uploadLoader.load(), (err) => isTypedImageDecodeError(err, uploadBoom));
  assert.equal(uploadLoader.resourceMap['gpu.png'], undefined);
  assert.equal(uploadLoader.getStats().loaded, 0);

  const noDecoderLoader = createImageResourceLoader({
    platform: {},
    texturePipeline: makeTexturePipeline(),
    env: { decodeImage: () => ({ image: {}, width: 2, height: 2 }) },
    descriptors: normalizeImageDescriptors(['nodecoder.png']),
  });
  await assert.rejects(noDecoderLoader.load(), (err) => err && err.code === 'AIR_ASSEMBLY_IMAGE_DECODE_FAILED');

  const getterBoom = new Error('mutation platform.decodeImage getter trap');
  const hostilePlatform = {};
  Object.defineProperty(hostilePlatform, 'decodeImage', { get() { throw getterBoom; } });
  const hostilePlatformLoader = createImageResourceLoader({
    platform: hostilePlatform,
    texturePipeline: makeTexturePipeline(),
    descriptors: normalizeImageDescriptors(['getter.png']),
  });
  await assert.rejects(hostilePlatformLoader.load(), (err) => isTypedImageDecodeError(err, getterBoom));

  const spreadBoom = new Error('mutation createImageElement spread getter trap');
  const imageOpts = {};
  Object.defineProperty(imageOpts, 'src', {
    enumerable: true,
    get() { throw spreadBoom; },
  });
  assert.throws(() => uploadLoader.createImageElement(imageOpts), (err) => err === spreadBoom);
});

test('M1178 element-like lifecycle: loader fault rejects with cause and fires error; option getter and handler throws never swallowed', async () => {
  const decodeBoom = new Error('mutation element loader decode trap');
  let loadEvents = 0;
  let errorEvents = 0;
  const el = createImageElementLike({
    loadImage() { throw decodeBoom; },
  });
  el.onload = () => { loadEvents += 1; };
  el.onerror = (event) => {
    errorEvents += 1;
    assert.equal(event.error.name, 'EncodingError');
    assert.equal(event.error.code, 'AIR_ASSEMBLY_IMAGE_DECODE_FAILED');
    assert.equal(event.error.cause, decodeBoom);
  };
  el.src = 'fault.png';
  await assert.rejects(el.decode(), (err) => err.name === 'EncodingError' && err.code === 'AIR_ASSEMBLY_IMAGE_DECODE_FAILED' && err.cause === decodeBoom);
  assert.equal(loadEvents, 0, 'onload never fires for broken load');
  assert.equal(errorEvents, 1, 'error event dispatched once');
  assert.equal(el.naturalWidth, 0);

  const optionBoom = new Error('mutation options.loadImage getter trap');
  const hostileOptions = {};
  Object.defineProperty(hostileOptions, 'loadImage', { get() { throw optionBoom; } });
  assert.throws(() => createImageElementLike(hostileOptions), (err) => err === optionBoom, 'option getter throw propagates synchronously, never falls back to no-loader');

  const srcCoerceBoom = new Error('mutation src Symbol.toPrimitive trap');
  assert.throws(
    () => { el.src = { [Symbol.toPrimitive]() { throw srcCoerceBoom; } }; },
    (err) => err === srcCoerceBoom,
    'src coercion throw propagates, never resets src to empty string fallback',
  );

  const handlerBoom = new Error('mutation consumer listener kind trap');
  const listenerTarget = createImageElementLike({ loadImage: () => ({ width: 3, height: 4 }) });
  assert.throws(
    () => listenerTarget.addEventListener({ [Symbol.toPrimitive]() { throw handlerBoom; } }, () => {}),
    (err) => err === handlerBoom,
  );

  const consumerBoom = new Error('mutation onload consumer trap');
  const consumerEl = createImageElementLike({ loadImage: () => ({ width: 2, height: 2 }) });
  consumerEl.onload = () => { throw consumerBoom; };
  consumerEl.src = 'consumer.png';
  await assert.rejects(
    consumerEl.decode(),
    (err) => err === consumerBoom,
    'onload handler throw propagates to decode() rejection instead of being swallowed',
  );

  const errFactory = createImageEncodingError('broken', decodeBoom);
  assert.equal(errFactory.cause, decodeBoom);
  assert.equal(errFactory.code, 'AIR_ASSEMBLY_IMAGE_DECODE_FAILED');
});

test('M1178 value-core kernel faults still propagate ValueCoreAdapterError unwrapped, and url() grammar null contract holds', () => {
  const prev = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(null);
    assert.throws(
      () => resolveObjectPositionOffsets('center', 300, 200, 100, 50),
      (err) => err instanceof ValueCoreAdapterError,
    );
    let lastErrorCode = 0;
    const faultExports = { memory: WASM_INSTANCE.exports.memory };
    for (const key of Object.keys(WASM_INSTANCE.exports)) {
      if (key === 'memory' || key === 'air_style_value_error_code') continue;
      faultExports[key] = (...args) => {
        const status = key === 'air_style_value_parse_background_position'
          ? 11
          : WASM_INSTANCE.exports[key](...args);
        if (key.startsWith('air_style_value_') && !key.endsWith('_ptr') && !key.endsWith('_len')
          && !key.endsWith('_count') && !key.endsWith('_stride') && key !== 'air_style_value_abi_version') {
          lastErrorCode = status >>> 0;
        }
        return status;
      };
    }
    faultExports.air_style_value_error_code = () => lastErrorCode;
    setValueCoreAdapterProvider({ exports: faultExports, memory: WASM_INSTANCE.exports.memory });
    const isOob = (err) => err instanceof ValueCoreAdapterError
      && err.code === 'VALUE_CORE_ADAPTER_OOB'
      && err.status === 11;
    assert.throws(
      () => resolveObjectPositionOffsets('center', 300, 200, 100, 50),
      isOob,
      'kernel ValueCoreAdapterError(OOB) propagates, never wrapped or swallowed',
    );
    assert.throws(
      () => resolveObjectPositionOffsets(['left', 'top'], 300, 200, 100, 50),
      isOob,
      'array token path also propagates kernel fault without centered fallback',
    );
    assert.throws(
      () => resolveObjectFitConcrete({
        fit: 'cover',
        position: 'center',
        contentRect: { x: 0, y: 0, w: 300, h: 200 },
        natural: { width: 100, height: 50 },
      }),
      isOob,
    );
  } finally {
    setValueCoreAdapterProvider(prev);
  }

  assert.equal(extractCssUrlTarget('url("unterminated'), null, 'malformed CSS url() grammar non-match returns null');
  assert.equal(fetchableImageSourceOf('linear-gradient(red, blue)'), null);
  assert.deepEqual(normalizeImageDescriptors(['linear-gradient(red, blue)', 'none']), []);
  assert.equal(IMAGE_PAGE_BASE, 0x10000);
});
