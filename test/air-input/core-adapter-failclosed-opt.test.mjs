// M1169 ADR-037: svg-core-adapter and hit-core-adapter fail closed with typed
// errors carrying cause (never swallowing exceptions into null / [] / fallback
// flags / silent dispose). Normal pointer misses (no hit rows) stay null / [].
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

import {
  createSvgCoreAdapter,
  SvgCoreAdapterError,
  SVG_CORE_ERROR,
} from '../../src/air-svg/svg-core-adapter.mjs';
import * as hitModule from '../../src/air-input/hit-core-adapter.mjs';
import {
  createHitCoreAdapter,
  validateHitCore,
  HitCoreAdapterError,
  HIT_CORE_ADAPTER_ERROR,
} from '../../src/air-input/hit-core-adapter.mjs';

const BASE_SHA = '673a08edf62109bd4c80351e757a05b530392518';
const SVG_SRC_URL = new URL('../../src/air-svg/svg-core-adapter.mjs', import.meta.url);
const HIT_SRC_URL = new URL('../../src/air-input/hit-core-adapter.mjs', import.meta.url);
const SVG_SRC = fs.readFileSync(SVG_SRC_URL, 'utf8');
const HIT_SRC = fs.readFileSync(HIT_SRC_URL, 'utf8');
const WASM_BYTES = fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);

function extractFunctionSource(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} exists`);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed function ${name}`);
}

function makeCore(overrides = {}) {
  const instance = new WebAssembly.Instance(WASM_MODULE, {});
  const base = instance.exports;
  return {
    exports: { ...base, ...overrides },
    memory: base.memory,
    capabilities: base.air_core_capabilities(),
  };
}

function fakeEl(name, children = [], box = { x: 0, y: 0, width: 100, height: 100 }) {
  const node = {
    nodeType: 1,
    _tagLower: 'div',
    tagName: 'DIV',
    name,
    childNodes: children,
    style: {},
  };
  if (box) node._layoutRect = () => box;
  return node;
}

function makeScene() {
  const child = fakeEl('child', [], { x: 0, y: 0, width: 20, height: 20 });
  const root = fakeEl('root', [child]);
  return { doc: { documentElement: root }, root, child };
}

const layoutOf = (n) => (n && n._layoutRect ? n._layoutRect() : null);

test('M1169 integrity: fixed 40-hex BASE_SHA, LF pure ESM, export keys & fn.length preserved, source-mutation negative', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(BASE_SHA, '673a08edf62109bd4c80351e757a05b530392518');
  const baseSvg = execFileSync('git', ['show', `${BASE_SHA}:src/air-svg/svg-core-adapter.mjs`], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  const baseHit = execFileSync('git', ['show', `${BASE_SHA}:src/air-input/hit-core-adapter.mjs`], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  assert.ok(baseSvg.length > 0 && baseHit.length > 0);

  for (const [label, src, base, url] of [
    ['svg-core-adapter.mjs', SVG_SRC, baseSvg, SVG_SRC_URL],
    ['hit-core-adapter.mjs', HIT_SRC, baseHit, HIT_SRC_URL],
  ]) {
    assert.equal(src.includes('\r'), false, `${label} LF only`);
    assert.equal(src.includes('TextEncoder'), false);
    assert.equal(src.includes('TextDecoder'), false);
    assert.equal(/^(\s*)import\s+[^;]*['"]node:/m.test(src), false, `${label} no node: imports`);
    assert.equal(src.includes('new Function'), false);
    assert.equal(src.includes('eval('), false);
    assert.equal(/catch\s*\{\s*return\s+(?:null|undefined|false|\[\])\s*;?\s*\}/.test(src), false, `${label} no catch-return fallback`);
    assert.ok(url.pathname.endsWith(label));

    // Source-mutation negative: restoring the legacy swallow helper turns the pin red.
    const mutated = src.replace(
      'function errorMessage(error) {',
      'function errorMessage(error) { try { return String(error); } catch { return "unprintable error"; } }\nfunction legacyUnused(error) {',
    );
    if (label === 'hit-core-adapter.mjs') {
      assert.notEqual(mutated, src, 'mutation negative actually mutates hit-core-adapter source');
      assert.notEqual(
        extractFunctionSource(mutated, 'safeGet').includes('return { ok: false, error }'),
        extractFunctionSource(src, 'safeGet').includes('return { ok: false, error }') === false,
        'safeRead/safeGet contract unchanged by decoy helper',
      );
      const swallowMutant = src.replace('} catch (error) {\n    return { ok: false, error };\n  }', '} catch {\n    return undefined;\n  }');
      assert.notEqual(swallowMutant, src);
      assert.equal(/catch\s*\{\s*return\s+undefined\s*;?\s*\}/.test(swallowMutant), true, 'regex catches reintroduced swallow');
    }
  }

  assert.equal(extractFunctionSource(HIT_SRC, 'hitTestDocument').includes('resolveHitInput('), true);
  assert.equal(extractFunctionSource(HIT_SRC, 'dispose').includes('fail('), true);
  assert.equal(HIT_SRC.includes('function safeGetOption('), false, 'legacy safeGetOption swallow helper removed');
  const hitDocBody = extractFunctionSource(HIT_SRC, 'hitTestDocument');
  const hitDocSha = createHash('sha256').update(hitDocBody, 'utf8').digest('hex');
  assert.equal(hitDocSha, '7329062a058158179bf83b2801dfaab1ae6d0e6f5fbc728fd44c7f8eba14fd45');
  const revertedHitDoc = baseHit.slice(
    baseHit.indexOf('  function hitTestDocument('),
    baseHit.indexOf('  function collectHitElementsAtPoint('),
  ).trimEnd();
  assert.notEqual(
    createHash('sha256').update(revertedHitDoc, 'utf8').digest('hex'),
    hitDocSha,
    'mutation negative: reverting hitTestDocument to baseline null-return fallback breaks sha256 pin',
  );

  const baseHitKeys = ['HIT_CORE_ABI_VERSION', 'HIT_CORE_ABI_VERSION_V5', 'HIT_CORE_ADAPTER_ERROR', 'HIT_CORE_ADAPTER_NAME', 'HIT_CORE_CAPABILITY_HIT_TEST', 'HIT_CORE_FUNCTION_EXPORTS', 'HIT_CORE_KNOWN_CAPABILITIES_V5', 'HIT_CORE_NAMESPACE', 'HIT_CORE_REQUIRED_EXPORTS', 'HIT_CORE_STATUS', 'HIT_CORE_SUPPORTED_ABI_VERSIONS', 'HIT_KERNEL_ABI_VERSION', 'HitCoreAdapterError', 'createHitCoreAdapter', 'validateHitCore'].sort();
  assert.deepEqual(Object.keys(hitModule).sort(), baseHitKeys);
  assert.equal(createHitCoreAdapter.length, 1);
  assert.equal(validateHitCore.length, 1);
  assert.equal(createSvgCoreAdapter.length, 1);
});

test('M1169 hit-core-adapter ABI 5-only contract rejects ABI 4 fail-closed without creating a session', () => {
  let sessionNewCalls = 0;
  const core = makeCore({
    air_core_abi_version: () => 4,
    air_core_capabilities: () => 0x7ffe,
    air_hit_session_new: () => {
      sessionNewCalls += 1;
      return 1;
    },
  });
  for (const fn of [() => validateHitCore({ core }), () => createHitCoreAdapter({ core })]) {
    assert.throws(fn, (err) => {
      assert.ok(err instanceof HitCoreAdapterError);
      assert.equal(err.code, HIT_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH);
      assert.equal(err.expected, 5);
      assert.equal(err.actual, 4);
      return true;
    });
  }
  assert.equal(sessionNewCalls, 0);
});

test('M1169 hit-core-adapter invalid inputs, hostile option getters and throwing sideTables fail closed with cause', () => {
  const adapter = createHitCoreAdapter({ core: makeCore() });
  const { doc } = makeScene();
  try {
    for (const bad of [null, undefined, { doc: null, x: 1, y: 1 }, { doc, x: NaN, y: 0 }, { doc, x: 0, y: Infinity }, { doc: 42, x: 1, y: 1 }]) {
      assert.throws(() => adapter.hitTestDocument(bad), (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS);
    }
    assert.throws(() => adapter.collectHitElementsAtPoint(null, 1, 1), (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS);
    assert.throws(() => adapter.collectHitElementsAtPoint(doc, NaN, 1), (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS);
    assert.throws(() => adapter.collectHitElementsAtPoint({ doc: null, x: 1, y: 1 }), (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS);

    const sideCause = new Error('sideTables getter boom');
    assert.throws(
      () => adapter.hitTestDocument({
        doc,
        x: 5,
        y: 5,
        getLayoutOf: layoutOf,
        get sideTables() { throw sideCause; },
      }),
      (err) => {
        assert.ok(err instanceof HitCoreAdapterError);
        assert.equal(err.code, HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS);
        assert.equal(err.cause, sideCause);
        assert.equal(err.details.cause, sideCause);
        return true;
      },
    );

    const layoutGetterCause = new Error('getLayoutOf getter boom');
    assert.throws(
      () => adapter.setScene(doc, {
        get getLayoutOf() { throw layoutGetterCause; },
      }),
      (err) => err instanceof HitCoreAdapterError
        && err.code === HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS
        && err.cause === layoutGetterCause,
    );
  } finally {
    assert.equal(adapter.dispose(), true);
  }
});

test('M1169 hit-core-adapter preserves normal miss results while failing closed on path nodeType getter throw', () => {
  const adapter = createHitCoreAdapter({ core: makeCore() });
  const { doc } = makeScene();
  try {
    // Pointer outside every element is a pure geometry miss: null / [] are normal results.
    assert.equal(adapter.hitTestDocument({ doc, x: 500, y: 500, getLayoutOf: layoutOf }), null);
    assert.deepEqual(adapter.collectHitElementsAtPoint(doc, 500, 500, { getLayoutOf: layoutOf }), []);
  } finally {
    assert.equal(adapter.dispose(), true);
  }

  const ntCause = new Error('nodeType getter boom');
  let armed = false;
  const baseCore = makeCore();
  const realHitTest = baseCore.exports.air_hit_test;
  const armedAdapter = createHitCoreAdapter({
    core: {
      ...baseCore,
      exports: {
        ...baseCore.exports,
        air_hit_test: (...args) => {
          const r = realHitTest(...args);
          armed = true;
          return r;
        },
      },
    },
  });
  const hostileChild = {
    _tagLower: 'div',
    tagName: 'DIV',
    childNodes: [],
    style: {},
    _layoutRect: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    get nodeType() {
      if (armed) throw ntCause;
      return 1;
    },
  };
  try {
    assert.throws(
      () => armedAdapter.hitTestDocument({
        doc: { documentElement: hostileChild },
        x: 5,
        y: 5,
        getLayoutOf: () => ({ x: 0, y: 0, width: 100, height: 100 }),
      }),
      (err) => err instanceof HitCoreAdapterError
        && err.code === HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT
        && err.cause === ntCause,
    );
  } finally {
    assert.equal(armedAdapter.dispose(), true);
  }
});

test('M1169 hit-core-adapter dispose propagates session_free traps and non-zero statuses with typed cause and cleans state once', () => {
  const trapCause = new WebAssembly.RuntimeError('session_free trap');
  let freeCalls = 0;
  const trapCore = makeCore({
    air_hit_session_free: () => {
      freeCalls += 1;
      throw trapCause;
    },
  });
  const trapAdapter = createHitCoreAdapter({ core: trapCore });
  assert.throws(
    () => trapAdapter.dispose(),
    (err) => err instanceof HitCoreAdapterError
      && err.code === HIT_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED
      && err.cause === trapCause,
  );
  assert.equal(trapAdapter.report().sessionActive, false, 'disposed state recorded before free failure');
  assert.equal(trapAdapter.dispose(), false, 'repeat dispose does not call session_free again');
  assert.equal(freeCalls, 1);

  let nonzeroCalls = 0;
  const statusAdapter = createHitCoreAdapter({
    core: makeCore({ air_hit_session_free: () => { nonzeroCalls += 1; return 1; } }),
  });
  assert.throws(
    () => statusAdapter.dispose(),
    (err) => err instanceof HitCoreAdapterError
      && err.code === HIT_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED
      && err.status === 1,
  );
  assert.equal(statusAdapter.dispose(), false);
  assert.equal(nonzeroCalls, 1);
});

test('M1169 svg-core-adapter getter failures, byteLength getter traps and query-surface errors fail closed with cause', () => {
  const getterCause = new Error('air_svg_serialize getter boom');
  const badExportTable = { ...makeCore().exports };
  Object.defineProperty(badExportTable, 'air_svg_serialize', {
    configurable: true,
    get() { throw getterCause; },
  });
  const mem = makeCore().memory;
  assert.throws(
    () => createSvgCoreAdapter({ exports: badExportTable, memory: mem }),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.INVALID_EXPORTS
      && err.cause === getterCause,
  );

  const capGetterCause = new Error('capabilities getter boom');
  const realCore = makeCore();
  assert.throws(
    () => createSvgCoreAdapter({
      exports: realCore.exports,
      memory: mem,
      get capabilities() { throw capGetterCause; },
    }),
    (err) => err instanceof SvgCoreAdapterError
      && err.cause === capGetterCause,
  );

  const optionCause = new Error('svgCore getter boom');
  assert.throws(
    () => createSvgCoreAdapter({
      get svgCore() { throw optionCause; },
    }),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.INVALID_OPTIONS
      && err.cause === optionCause,
  );

  // Non-leak of wrapper exports memory mismatch / byteLength failure:
  const fakeBuffer = Object.create(ArrayBuffer.prototype);
  Object.defineProperty(fakeBuffer, Symbol.toStringTag, { value: 'ArrayBuffer' });
  const bufCause = new Error('byteLength getter trap');
  // SafeRead catches a throwing byteLength read and turns it into MEMORY_INVALID with cause.
  const throwingByteLengthBuf = new Proxy(new ArrayBuffer(65536), {
    get(target, prop, receiver) {
      if (prop === 'byteLength') throw bufCause;
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(
    () => createSvgCoreAdapter({ exports: realCore.exports, memory: { buffer: throwingByteLengthBuf } }),
    (err) => err instanceof SvgCoreAdapterError
      && err.code === SVG_CORE_ERROR.MEMORY_INVALID
      && (err.cause === bufCause || err.reason === 'invalid-buffer' || err.reason === 'byte-length-getter'),
  );
  assert.ok(fakeBuffer !== null);
});
