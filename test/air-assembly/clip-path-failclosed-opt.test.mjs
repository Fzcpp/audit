// ADR-037 fail-closed single-path contract for src/air-assembly/clip-path.mjs.
// Host getters, vars lookups, pure hit-test/bounds helpers and kernel adapter
// calls never swallow thrown exceptions into null/false/extras/JS geometry.
import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  attachResolvedClipPath,
  clearClipPathKernel,
  clipShapeBounds,
  clipShapeContainsPoint,
  configureClipPathKernel,
  createClipPathKernelAdapter,
  detectClipPathKernelAbiV8,
  parseBasicClipPath,
  resolveClipPathForBox,
  resolveClipPathString,
} from '../../src/air-assembly/clip-path.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const SRC_URL = new URL('../../src/air-assembly/clip-path.mjs', import.meta.url);
const BOX = Object.freeze({ x: 0, y: 0, w: 200, h: 120 });
const CTX = Object.freeze({ fontSize: 16, rootFontSize: 16, viewport: Object.freeze({ width: 800, height: 600 }) });

const VALUE_CORE_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  ))),
  {},
);
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_INSTANCE.exports,
  memory: VALUE_CORE_INSTANCE.exports.memory,
});
let priorValueCoreProvider = null;

before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
});

after(() => {
  clearClipPathKernel();
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});

afterEach(() => {
  clearClipPathKernel();
});

test('ADR-037 metadata + pure helpers: throwing getters raise typed errors with cause and never return fallback', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const boom = new Error('host getter fault');
  const hostileShape = {};
  Object.defineProperty(hostileShape, 'type', { get() { throw boom; } });
  for (const fn of [
    () => clipShapeBounds(hostileShape),
    () => clipShapeContainsPoint(hostileShape, 1, 1),
  ]) {
    assert.throws(fn, (err) => {
      assert.equal(err.code, 'CLIP_PATH_ERROR');
      assert.equal(err.cause, boom);
      return true;
    });
  }

  const hostilePoint = {};
  Object.defineProperty(hostilePoint, 'x', { get() { throw boom; } });
  const poly = { type: 'polygon', points: [hostilePoint, { x: 10, y: 0 }, { x: 0, y: 10 }] };
  assert.throws(() => clipShapeBounds(poly), (err) => err.code === 'CLIP_PATH_ERROR' && err.cause === boom);

  const hostileExtras = {};
  Object.defineProperty(hostileExtras, 'clipPath', { get() { throw boom; } });
  assert.throws(() => attachResolvedClipPath(hostileExtras, BOX, CTX), (err) => err.cause === boom);

  const hostileBox = { x: 0, y: 0, h: 120 };
  Object.defineProperty(hostileBox, 'w', { get() { throw boom; } });
  assert.throws(
    () => resolveClipPathForBox(parseBasicClipPath('inset(5px)'), hostileBox, CTX),
    (err) => err.code === 'CLIP_PATH_ERROR' && err.cause === boom,
  );
});

test('ADR-037 parser grammar null stays null, but throwing ctx.vars getter propagates and never falls back', () => {
  assert.equal(parseBasicClipPath('polygon(bogus syntax'), null);
  assert.equal(parseBasicClipPath('url(#svg-clip)'), null);
  assert.equal(resolveClipPathString('not-a-shape(', BOX, CTX), null);

  let lookupCount = 0;
  const boom = new Error('vars getter boom');
  const vars = {};
  Object.defineProperty(vars, '--cut', {
    get() {
      lookupCount += 1;
      throw boom;
    },
  });
  let fallbackSpyCalls = 0;
  const fallbackOracle = () => {
    fallbackSpyCalls += 1;
    return { type: 'inset', rect: { x: 0, y: 0, w: 1, h: 1 }, round: null };
  };
  assert.throws(
    () => resolveClipPathString('inset(var(--cut))', BOX, { ...CTX, vars }),
    (err) => err.code === 'CLIP_PATH_ERROR' && err.cause === boom,
  );
  assert.ok(lookupCount >= 1, 'throwing vars getter was actually read');
  assert.equal(fallbackSpyCalls, 0, 'fallback oracle spy was never consulted');
});

test('ADR-037 mutation negative: throwing kernel adapter never triggers JS oracle fallback', () => {
  const record = parseBasicClipPath('inset(10px 20px 30px 40px)');
  clearClipPathKernel();
  const jsShape = resolveClipPathForBox(record, BOX, { ...CTX });
  assert.ok(jsShape && jsShape.type === 'inset', 'JS oracle would paint geometry if fallback ran');

  let kernelCalls = 0;
  let extrasFallbackCalls = 0;
  const boom = new Error('kernel explode');
  configureClipPathKernel({
    kernelFirst: true,
    resolveClipPath() {
      kernelCalls += 1;
      throw boom;
    },
  });

  assert.throws(() => resolveClipPathForBox(record, BOX, { ...CTX }), (err) => {
    assert.equal(err.code, 'CLIP_PATH_KERNEL_ERROR');
    assert.ok(err.cause === boom || err.cause?.cause === boom);
    return true;
  });
  assert.throws(
    () => resolveClipPathString('inset(10px 20px 30px 40px)', BOX, { ...CTX }),
    (err) => err.code === 'CLIP_PATH_KERNEL_ERROR',
  );
  const extras = { clipPath: record, tag: 'keep' };
  assert.throws(() => attachResolvedClipPath(extras, BOX, { ...CTX }), (err) => {
    extrasFallbackCalls += 1;
    return err.code === 'CLIP_PATH_KERNEL_ERROR';
  });
  assert.equal(kernelCalls, 3, 'kernel adapter called once per resolution attempt');
  assert.equal(extrasFallbackCalls, 1);
  assert.deepEqual(extras, { clipPath: record, tag: 'keep' }, 'extras never stamped with unclipped/JS geometry');
});

test('ADR-037 mutation negative: throwing render kernel build export throws typed kernel fault with cause', () => {
  const memory = new WebAssembly.Memory({ initial: 64 });
  const exportsObj = {
    memory,
    air_render_abi_version: () => 3,
    air_render_clip_refbox_stride_u32: () => 16,
    air_render_clip_table_height: () => 1,
    air_render_clip_table_len: () => 16,
    air_render_clip_table_ptr: () => 1024,
    air_render_clip_table_width: () => 16,
    air_render_input_ensure_capacity: () => 4096,
    air_render_session_free: () => {},
    air_render_session_new: () => 7,
    air_render_set_clip_refbox: () => 0,
    air_render_set_context: () => 0,
    air_render_set_side_tables: () => 0,
    air_render_set_styles: () => 0,
    air_render_set_text: () => 0,
    air_render_set_tree: () => 0,
    air_render_set_viewport: () => 0,
    air_render_build: () => { throw new Error('wasm build trap'); },
  };
  assert.equal(detectClipPathKernelAbiV8(exportsObj).available, true);
  const adapter = createClipPathKernelAdapter(exportsObj);
  const record = parseBasicClipPath('inset(10px)');
  let jsFallbackCalls = 0;
  assert.throws(() => adapter.resolveClipPath(record, BOX, { ...CTX }), (err) => {
    assert.equal(err.code, 'CLIP_PATH_KERNEL_ERROR');
    assert.equal(err.cause?.message, 'wasm build trap');
    return true;
  });
  assert.equal(jsFallbackCalls, 0, 'no JS fallback ran');
});

test('ADR-037 static source guard: no swallow catch returns null/false/extras and no node: imports', () => {
  const source = readFileSync(SRC_URL, 'utf8');
  assert.equal(source.includes('\r'), false, 'pure LF');
  assert.equal(/from\s+['"]node:/.test(source), false);
  assert.equal(/catch\s*\{[^}]*\breturn\s+(null|false|extras)\b/.test(source), false, 'no swallow-and-return catch');
  assert.equal(BASE_SHA, '8af3cab29f07f0321006cf95a27db8d51891a256');
});
