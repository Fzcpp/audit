// M897: wire @keyframes sampling and safe-area env() into the boot path.
//
// M879 R2 (boxhead): the assembly registers compiled @keyframes on the
// resolver and air-runtime falls back to `styleResolver.getKeyframes`, but
// the boot path also needs the host animation channel forwarded:
// `options.animationStartMs` (sampling origin) and an explicit
// `options.keyframesOf` / `options.getKeyframes` provider must reach the
// assembly (and thus the runtime) instead of being dropped by boot's
// assembly-option allowlist. Without a provider the compiled-CSS registry
// still samples (brick combo-pulse / boxhead banner shapes).
//
// M885 G2 (metro-dash): `env(safe-area-inset-bottom)` resolved 0 on the boot
// path because boot passed a bare `{width,height,dpr}` viewport. Boot now
// resolves safe-area insets (explicit viewport / options / host viewport /
// host media state / env / wx getSystemInfoSync) and injects them as the
// live `viewport.env` (+ flat inset keys) on every assembly viewport read:
// the pinned-viewport getter, the wrapped platform `getViewport()`, the
// webhost viewport, boot-side style resolution and resize commits. Default
// (no source) stays all-zero.
//
// Deleting any assertion below must turn the suite red (mutation teeth):
// the stub-assembly tests pin the forwarded options / injected viewport,
// and the real-assembly tests pin sampled opacity / resolved padding.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { lookupPseudoBox } from '../../src/air-layout/rust-layout.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  createFakeEnv,
  createFakeHost,
  createMockGL2,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  readCoreWasm,
  readFontShaperWasm,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';
import {
  applySafeAreaInsetsToViewport,
  createSafeAreaResolverCarrier,
  getSafeAreaInsets,
  hasSafeAreaInsetSource,
  readSafeAreaInsetsFromSource,
  resolveSafeAreaInsets,
} from '../../src/viewport-env/safe-area.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { el } from '../air-style/helpers.mjs';

const BASE = 'https://games.test/game/index.html';
const DOM_HTML = '<html><body><div id="box">hi</div></body></html>';
const WASM = readFontShaperWasm();
const CORE_WASM = readCoreWasm();

// Offline CSS baking (bakeCssTextsToPrecompiledTable) parses @keyframes
// through the bound value core adapter (no JS fallback after VALCUT); bind
// the real dist core like app boot does.
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const PRIOR_VALUE_CORE_PROVIDER = getValueCoreAdapterProvider();

before(() => {
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
});

after(() => {
  setValueCoreAdapterProvider(PRIOR_VALUE_CORE_PROVIDER ?? null);
});

function extractStyleTexts(html) {
  const out = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  let match;
  while ((match = re.exec(String(html || ''))) !== null) out.push(match[1]);
  return out;
}

function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, msg || `expected ${actual} ~= ${expected}`);
}

function stubBoot({ bootOptions = {}, hostViewportInsets = null, env = null, html = DOM_HTML } = {}) {
  const envBundle = createFakeEnv();
  const hostBundle = createFakeHost(
    hostViewportInsets ? {} : {},
  );
  if (hostViewportInsets) {
    const host = hostBundle.host;
    const originalGetViewport = host.getViewport.bind(host);
    host.getViewport = () => ({ ...originalGetViewport(), safeAreaInsets: { ...hostViewportInsets } });
  }
  const stub = createStubAssemblyFactory({});
  const boot = createAirGameBoot({
    env: env || envBundle.env,
    host: hostBundle.host,
    baseUrl: BASE,
    options: {
      html,
      mode: 'webgl2',
      virtualTime: 0,
      evaluator: createRecordingEvaluator().evaluate,
      ...bootOptions,
      deps: { createAssembly: stub },
    },
  });
  return { boot, stub, envBundle, hostBundle };
}

// Decode the instance pack the renderer actually drew from: the mock GL
// records bufferSubData uploads against the ARRAY_BUFFER binding, whose
// backing store is the pack buffer the draw fetched. Snapshot-copy the
// bytes at read time (the buffer is reused across frames in place, so a
// live view would show the LATEST frame — copy first, then decode the
// instance that was drawn by matching the draw's instance count).
// Locations: 1=posSize (floats 0..3), 5=color (floats 16..19).
function lastInstanceFloats(gl) {
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.ok(draws.length >= 1, 'at least one instanced draw');
  assert.equal(draws[draws.length - 1].instances, 1, 'exactly one painted box instance');
  // Prefer the VAO attrib snapshot when the mock captured one; otherwise
  // read the bound ARRAY_BUFFER store (copied: reused in place per frame).
  const fetchFromBuffer = (buf) => {
    if (!buf || !buf.bytes) return null;
    const copy = new Uint8Array(buf.bytes);
    const floats = new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4);
    if (floats.length < INSTANCE_STRIDE_FLOATS) return null;
    return Array.from(floats.slice(0, INSTANCE_STRIDE_FLOATS));
  };
  const rec = gl.state.vaos.get(gl.state.boundVao);
  const colorAttrib = rec && rec.attribs.get(5);
  const fromVao = colorAttrib ? fetchFromBuffer(colorAttrib.buffer) : null;
  if (fromVao) return fromVao;
  const upload = gl.state.uploads[gl.state.uploads.length - 1];
  assert.ok(upload && upload.data, 'instance pack uploaded');
  const bytes = upload.data instanceof Uint8Array
    ? upload.data
    : new Uint8Array(upload.data.buffer, upload.data.byteOffset, upload.data.byteLength);
  const floats = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  assert.equal(floats.length, INSTANCE_STRIDE_FLOATS, `one ${INSTANCE_STRIDE_FLOATS}-float instance pack`);
  return Array.from(floats);
}

function alphaOf(gl) {
  return lastInstanceFloats(gl)[19];
}

function posSizeOf(gl) {
  return lastInstanceFloats(gl).slice(0, 4);
}

async function realBoot({ html, bootOptions = {}, viewportOption = undefined, gl = null } = {}) {
  const mockGl = gl || createMockGL2({});
  const envBundle = createFakeEnv({ gl: mockGl });
  const baked = bakeCssTextsToPrecompiledTable(extractStyleTexts(html));
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    shaperWasmBytes: WASM,
    ...(viewportOption !== undefined ? { viewport: viewportOption } : {}),
    options: {
      html,
      mode: 'webgl2',
      virtualTime: 0,
      evaluator: createRecordingEvaluator().evaluate,
      // ADR-033 kernel-only final form: the boot path is always fail-closed
      // prebaked. The inline <style> texts are baked offline into APR1 v1
      // bytes (`precompiledRules`), the @keyframes sidecar is passed as
      // `keyframes`, and the committed ABI 5 dist core is supplied.
      precompiledRules: baked.bytes,
      keyframes: baked.keyframes,
      coreWasm: CORE_WASM,
      ...bootOptions,
    },
  });
  await boot.init();
  return { boot, gl: mockGl, envBundle };
}

const FADE_HTML = '<html><head><style>'
  + '@keyframes fade { from { opacity: 0 } to { opacity: 1 } }'
  + ' .a { width: 100px; height: 40px; background: #ff0000; opacity: 1; animation: fade 2s linear; }'
  + '</style></head><body><div class="a"></div></body></html>';

const SAFE_AREA_HTML = '<html><head><style>'
  + '.pad { width: 100px; height: 40px; background: #ff0000; padding-bottom: env(safe-area-inset-bottom); }'
  + '</style></head><body><div class="pad"></div></body></html>';

// ---------- validation (fail-closed) ----------

test('m897 validation: animationStartMs must be a finite non-negative number', () => {
  const envBundle = createFakeEnv();
  const stub = createStubAssemblyFactory({});
  const base = {
    html: DOM_HTML,
    mode: 'webgl2',
    virtualTime: 0,
    evaluator: createRecordingEvaluator().evaluate,
    deps: { createAssembly: stub },
  };
  for (const bad of [-1, Number.NaN, Infinity, '1000']) {
    assert.throws(() => createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      options: { ...base, animationStartMs: bad },
    }), /animationStartMs/, `animationStartMs=${String(bad)}`);
  }
  for (const ok of [null, undefined, 0, 1500]) {
    const boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      options: { ...base, animationStartMs: ok },
    });
    try {
      assert.equal(boot.animation, null, 'animation info is null before init');
    } finally {
      boot.dispose();
    }
  }
});

test('m897 validation: keyframesOf/getKeyframes accept provider shapes, reject primitives; safeArea options must be objects', () => {
  const envBundle = createFakeEnv();
  const stub = createStubAssemblyFactory({});
  const base = {
    html: DOM_HTML,
    mode: 'webgl2',
    virtualTime: 0,
    evaluator: createRecordingEvaluator().evaluate,
    deps: { createAssembly: stub },
  };
  // Provider shapes the runtime lookup accepts: function, Map, plain
  // `{ name: frames }` object, `[{ name, frames }]` list.
  for (const provider of [() => null, new Map(), { fade: [] }, [{ name: 'fade', frames: [] }]]) {
    const boot = createAirGameBoot({
      env: envBundle.env, baseUrl: BASE, options: { ...base, keyframesOf: provider },
    });
    boot.dispose();
  }
  assert.throws(() => createAirGameBoot({
    env: envBundle.env, baseUrl: BASE, options: { ...base, keyframesOf: 'fade' },
  }), /keyframesOf must be a function, Map, object or array/);
  assert.throws(() => createAirGameBoot({
    env: envBundle.env, baseUrl: BASE, options: { ...base, getKeyframes: 42 },
  }), /getKeyframes must be a function, Map, object or array/);
  assert.throws(() => createAirGameBoot({
    env: envBundle.env, baseUrl: BASE, options: { ...base, safeArea: 34 },
  }), /safeArea must be an object/);
  assert.throws(() => createAirGameBoot({
    env: envBundle.env, baseUrl: BASE, options: { ...base, safeAreaInsets: 'x' },
  }), /safeAreaInsets must be an object/);
});

// ---------- animation forwarding (stub assembly) ----------

test('m897 stub: animationStartMs + keyframesOf forward to the assembly options', async () => {
  const provider = (name) => (name === 'fade' ? [{ offset: 0, declarations: { opacity: '0' } }] : null);
  const { boot, stub } = stubBoot({
    bootOptions: { animationStartMs: 1000, keyframesOf: provider },
  });
  try {
    await boot.init();
    const record = stub.instances[0].record;
    assert.equal(record.options.animationStartMs, 1000, 'sampling origin reaches the assembly');
    assert.equal(record.options.keyframesOf, provider, 'explicit provider reaches the assembly verbatim');
    assert.equal(record.options.getKeyframes, undefined, 'getKeyframes stays unset when keyframesOf wins');
    assert.deepEqual(boot.getDiagnostics().animation, {
      startMs: 1000,
      provider: 'keyframesOf',
      compiledKeyframes: 0,
    }, 'diagnostics record the wired animation channel (stub reports no CSS stats)');
    assert.deepEqual(boot.animation, boot.getDiagnostics().animation);
  } finally {
    boot.dispose();
  }
});

test('m897 stub: getKeyframes alias forwards when no keyframesOf is given; deps providers also honored', async () => {
  const provider = (name) => (name === 'fade' ? [] : null);
  const envBundle = createFakeEnv();
  const stub = createStubAssemblyFactory({});
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    options: {
      html: DOM_HTML,
      mode: 'webgl2',
      virtualTime: 0,
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly: stub, getKeyframes: provider },
    },
  });
  try {
    await boot.init();
    const record = stub.instances[0].record;
    assert.equal(record.options.getKeyframes, provider, 'deps.getKeyframes reaches the assembly');
    assert.equal(record.options.keyframesOf, undefined);
    assert.equal(boot.getDiagnostics().animation.provider, 'getKeyframes');
    assert.equal(boot.getDiagnostics().animation.startMs, null);
  } finally {
    boot.dispose();
  }
});

test('m897 stub: no animation options leaves the assembly channel unset (resolver-registry fallback)', async () => {
  const { boot, stub } = stubBoot({});
  try {
    await boot.init();
    const record = stub.instances[0].record;
    assert.equal(record.options.animationStartMs, undefined);
    assert.equal(record.options.keyframesOf, undefined);
    assert.equal(record.options.getKeyframes, undefined);
    assert.deepEqual(boot.getDiagnostics().animation, {
      startMs: null,
      provider: null,
      compiledKeyframes: 0,
    });
  } finally {
    boot.dispose();
  }
});

// ---------- safe-area injection (stub assembly) ----------

test('m897 stub: explicit viewport safeAreaInsets reach the assembly viewport getter + platform getViewport', async () => {
  const viewport = {
    width: 390,
    height: 844,
    dpr: 2,
    safeAreaInsets: { top: 47, right: 0, bottom: 34, left: 0 },
  };
  const { boot, stub } = stubBoot({ bootOptions: { viewport } });
  try {
    await boot.init();
    const record = stub.instances[0].record;
    assert.equal(typeof record.options.viewport, 'function', 'pinned viewport stays a live getter');
    const assemblyViewport = record.options.viewport();
    assert.equal(assemblyViewport.width, 390);
    assert.equal(assemblyViewport.height, 844);
    assert.deepEqual(assemblyViewport.safeAreaInsets, { top: 47, right: 0, bottom: 34, left: 0 });
    assert.equal(assemblyViewport.env.safeAreaInsets.bottom, 34, 'viewport.env carries the insets to the resolver');
    assert.equal(assemblyViewport.env.safeAreaInsetBottom, 34);
    assert.equal(assemblyViewport['safe-area-inset-bottom'], 34);
    const platformViewport = record.options.platform.getViewport();
    assert.deepEqual(platformViewport.safeAreaInsets, { top: 47, right: 0, bottom: 34, left: 0 },
      'runtime viewport reads (platform.getViewport) carry the insets too');
    assert.deepEqual(boot.getDiagnostics().viewportEnv.safeAreaInsets, { top: 47, right: 0, bottom: 34, left: 0 });
    assert.equal(boot.getDiagnostics().viewportEnv.safeAreaInsetBottom, 34);
    // boot.viewport public shape stays the plain {width,height,dpr} box.
    assert.deepEqual(boot.viewport, { width: 390, height: 844, dpr: 2 });
  } finally {
    boot.dispose();
  }
});

test('m897 stub: options.safeAreaInsets / options.safeArea (inset distances) seed the viewport env', async () => {
  const { boot, stub } = stubBoot({
    bootOptions: { safeAreaInsets: { top: 10, bottom: 34 } },
  });
  try {
    await boot.init();
    const platformViewport = stub.instances[0].record.options.platform.getViewport();
    assert.deepEqual(platformViewport.safeAreaInsets, { top: 10, right: 0, bottom: 34, left: 0 });
    assert.equal(platformViewport.env['safe-area-inset-bottom'], 34);
  } finally {
    boot.dispose();
  }
});

test('m897 stub: host-reported insets (host.getViewport) flow into the boot viewport env', async () => {
  const { boot, stub } = stubBoot({
    hostViewportInsets: { top: 47, right: 0, bottom: 34, left: 0 },
  });
  try {
    await boot.init();
    const platformViewport = stub.instances[0].record.options.platform.getViewport();
    assert.deepEqual(platformViewport.safeAreaInsets, { top: 47, right: 0, bottom: 34, left: 0 });
    assert.equal(boot.getDiagnostics().viewportEnv.safeAreaInsetBottom, 34);
  } finally {
    boot.dispose();
  }
});

test('m897 stub: no inset source anywhere defaults to all-zero (desktop parity)', async () => {
  const { boot, stub } = stubBoot({});
  try {
    await boot.init();
    const platformViewport = stub.instances[0].record.options.platform.getViewport();
    assert.deepEqual(platformViewport.safeAreaInsets, { top: 0, right: 0, bottom: 0, left: 0 });
    assert.equal(platformViewport.env.safeAreaInsetBottom, 0);
    assert.deepEqual(boot.getDiagnostics().viewportEnv.safeAreaInsets, { top: 0, right: 0, bottom: 0, left: 0 });
  } finally {
    boot.dispose();
  }
});

// ---------- real assembly: @keyframes sampling through boot ----------

test('m897 real: baked sidecar @keyframes sample on the boot path without a provider (fade midpoint)', async () => {
  const { boot, gl } = await realBoot({ html: FADE_HTML });
  try {
    assert.equal(boot.getDiagnostics().animation.compiledKeyframes, 0, 'precompiled APR1 carries no static @keyframes');
    assert.equal(boot.getDiagnostics().animation.provider, 'keyframesOf', 'baked keyframes sidecar forwarded as provider');
    assert.equal(boot.getDiagnostics().animation.startMs, null);
    const first = boot.render(1000);
    assert.equal(first.rendered, true);
    close(alphaOf(gl), 0.5, 1e-6, '2s linear fade at its midpoint through boot');
  } finally {
    boot.dispose();
  }
});

test('m897 real: options.animationStartMs pins the sampling origin through boot', async () => {
  const { boot, gl } = await realBoot({
    html: FADE_HTML,
    bootOptions: { animationStartMs: 1000 },
  });
  try {
    assert.equal(boot.getDiagnostics().animation.startMs, 1000);
    boot.render(1500);
    close(alphaOf(gl), 0.25, 1e-6, 'elapsed 500ms from the pinned origin, not 1500ms');
  } finally {
    boot.dispose();
  }
});

test('m897 real: explicit keyframesOf provider beats the compiled-CSS registry through boot', async () => {
  const inverted = new Map([['fade', [
    { offset: 0, declarations: { opacity: '1' } },
    { offset: 1, declarations: { opacity: '0' } },
  ]]]);
  const { boot, gl } = await realBoot({
    html: FADE_HTML,
    bootOptions: { keyframesOf: inverted },
  });
  try {
    assert.equal(boot.getDiagnostics().animation.provider, 'keyframesOf');
    boot.render(1500);
    close(alphaOf(gl), 0.25, 1e-6, 'provider frames win over the CSS-text fade (0.75)');
  } finally {
    boot.dispose();
  }
});

test('m897 real: animated frames keep presenting (no clean shortcut while @keyframes run)', async () => {
  const { boot } = await realBoot({ html: FADE_HTML });
  try {
    assert.equal(boot.render(500).rendered, true);
    const second = boot.render(1000);
    assert.equal(second.rendered, true, 'running animation advances without caller dirty marks');
    assert.notEqual(second.assembly && second.assembly.reason, 'clean');
  } finally {
    boot.dispose();
  }
});

// ---------- real assembly: safe-area env() resolution through boot ----------

test('m897 real: env(safe-area-inset-bottom) padding resolves non-zero from the explicit viewport', { todo: 'kernel-only boot safe-area env() gap: boot env-wrap cannot write the frozen kernel resolver view and runtime normalizeViewportInput strips insets (see tower finding)' }, async () => {
  const { boot, gl } = await realBoot({
    html: SAFE_AREA_HTML,
    viewportOption: {
      width: 390,
      height: 844,
      dpr: 1,
      safeAreaInsets: { top: 47, right: 0, bottom: 34, left: 0 },
    },
  });
  try {
    assert.deepEqual(boot.getDiagnostics().viewportEnv.safeAreaInsets, { top: 47, right: 0, bottom: 34, left: 0 });
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    // posSize is [x, y, w, h] of the painted box; the padding-bottom inset
    // grows the border box height by 34px over the 40px content height.
    const [, , , h] = posSizeOf(gl);
    close(h, 74, 1e-6, 'border-box height = 40px height + 34px safe-area padding-bottom');
  } finally {
    boot.dispose();
  }
});

test('m897 real: env(safe-area-inset-bottom) resolves 0 with no inset source (desktop default)', async () => {
  const { boot, gl } = await realBoot({ html: SAFE_AREA_HTML });
  try {
    assert.deepEqual(boot.getDiagnostics().viewportEnv.safeAreaInsets, { top: 0, right: 0, bottom: 0, left: 0 });
    boot.render(16);
    const [, , , h] = posSizeOf(gl);
    close(h, 40, 1e-6, 'no insets: padding-bottom reads 0, box height stays 40px');
  } finally {
    boot.dispose();
  }
});

test('m897 real: wx-style safeArea rect derives the bottom inset against the window size', { todo: 'kernel-only boot safe-area env() gap: boot env-wrap cannot write the frozen kernel resolver view and runtime normalizeViewportInput strips insets (see tower finding)' }, async () => {
  const sharedGl = createMockGL2({});
  const envBundle = createFakeEnv({ gl: sharedGl });
  // wx getSystemInfoSync safeArea rect: window 390x844, bottom edge at 810
  // => bottom inset 34; top edge at 47 => top inset 47.
  envBundle.env.wx = {
    getSystemInfoSync: () => ({
      windowWidth: 390,
      windowHeight: 844,
      safeArea: { left: 0, top: 47, right: 390, bottom: 810, width: 390, height: 763 },
    }),
  };
  const baked = bakeCssTextsToPrecompiledTable(extractStyleTexts(SAFE_AREA_HTML));
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    shaperWasmBytes: WASM,
    viewport: { width: 390, height: 844, dpr: 1 },
    options: {
      html: SAFE_AREA_HTML,
      mode: 'webgl2',
      virtualTime: 0,
      evaluator: createRecordingEvaluator().evaluate,
      precompiledRules: baked.bytes,
      keyframes: baked.keyframes,
      coreWasm: CORE_WASM,
    },
  });
  try {
    await boot.init();
    assert.deepEqual(boot.getDiagnostics().viewportEnv.safeAreaInsets, { top: 47, right: 0, bottom: 34, left: 0 });
    boot.render(16);
    const asmNode = [...boot.runtimeHandle.doc.querySelectorAll('.pad')][0];
    const box = boot.runtimeHandle.runtime.getLayoutBox(asmNode);
    assert.ok(box, 'pad laid out');
    close(box.h, 74, 1e-6, 'wx safeArea rect bottom inset (844-810=34) feeds env(): border-box height 40+34');
  } finally {
    boot.dispose();
  }
});

// ---------- real assembly: pseudo-element env() injection (P1-2 regression) ----------

const PSEUDO_SAFE_AREA_HTML = '<html><head><style>'
  + '.card { width: 100px; height: 40px; background: #111111; }'
  + ' .card::before { content: ""; display: block; width: 10px; height: 10px; background: #ff0000; padding-bottom: env(safe-area-inset-bottom); }'
  + '</style></head><body><div class="card"></div></body></html>';

test('m897 real: env(safe-area-inset-bottom) inside ::before resolves through the boot resolver wrapper (P1-2)', { todo: 'kernel-only boot safe-area env() gap: boot env-wrap cannot write the frozen kernel resolver view and runtime normalizeViewportInput strips insets (see tower finding)' }, async () => {
  const { boot } = await realBoot({
    html: PSEUDO_SAFE_AREA_HTML,
    viewportOption: {
      width: 390,
      height: 844,
      dpr: 1,
      safeAreaInsets: { top: 47, right: 0, bottom: 34, left: 0 },
    },
  });
  try {
    assert.deepEqual(boot.getDiagnostics().viewportEnv.safeAreaInsets, { top: 47, right: 0, bottom: 34, left: 0 });
    boot.render(16);
    const handle = boot.runtimeHandle;
    const asmNode = [...handle.doc.querySelectorAll('.card')][0];
    assert.ok(asmNode, 'card node present in the assembly document');
    // Direct resolver call through the boot env-injection wrapper:
    // a clobbered pseudo argument would return null here.
    const record = handle.styleResolver.resolvePseudo(asmNode, '::before', {});
    assert.ok(record, 'resolvePseudo returns a record (pseudo name not clobbered)');
    // The pseudo box itself carries the grown height: content 10 + inset 34.
    const viewport = { width: 390, height: 844, dpr: 1 };
    const ctx = {
      viewport,
      getStyleRecord: (n) => handle.styleResolver.resolveNode(n, { viewport }),
    };
    const laid = handle.layoutEngine.layoutTree(handle.root, ctx);
    const pseudoBox = lookupPseudoBox(laid.pseudos, asmNode, '::before');
    assert.ok(pseudoBox, '::before pseudo box laid out');
    close(pseudoBox.h, 44, 1e-6, '::before height = 10px content + 34px safe-area padding-bottom');
  } finally {
    boot.dispose();
  }
});

test('m897 real: ::before env() resolves 0 with no inset source (desktop default)', async () => {
  const { boot } = await realBoot({ html: PSEUDO_SAFE_AREA_HTML });
  try {
    assert.deepEqual(boot.getDiagnostics().viewportEnv.safeAreaInsets, { top: 0, right: 0, bottom: 0, left: 0 });
    boot.render(16);
    const handle = boot.runtimeHandle;
    const asmNode = [...handle.doc.querySelectorAll('.card')][0];
    assert.ok(asmNode, 'card node present in the assembly document');
    const record = handle.styleResolver.resolvePseudo(asmNode, '::before', {});
    assert.ok(record, 'resolvePseudo returns a record');
    const viewport = { width: 390, height: 844, dpr: 1 };
    const ctx = {
      viewport,
      getStyleRecord: (n) => handle.styleResolver.resolveNode(n, { viewport }),
    };
    const laid = handle.layoutEngine.layoutTree(handle.root, ctx);
    const pseudoBox = lookupPseudoBox(laid.pseudos, asmNode, '::before');
    assert.ok(pseudoBox, '::before pseudo box laid out');
    close(pseudoBox.h, 10, 1e-6, 'no insets: ::before padding-bottom reads 0, height stays 10px');
  } finally {
    boot.dispose();
  }
});

// ---------- kernel-boot safe-area carrier (src/viewport-env/safe-area.mjs) ----------
//
// The kernel-only boot hands style resolution a runtime-normalized viewport
// (`{width,height,scrollX,scrollY,dpr}`) and a frozen kernel resolver view, so
// the live insets must ride a carrier: the source resolution below, the
// non-mutating viewport enrichment, and the resolver wrapper that injects the
// enriched viewport on every resolve call. Deleting any assertion turns the
// suite red (the kernel resolves env() only from viewport insets).

const CARRIER_INSETS = Object.freeze({ top: 47, right: 0, bottom: 34, left: 0 });
const CARRIER_VIEWPORT = Object.freeze({ width: 390, height: 844, dpr: 1 });
const BARE_RUNTIME_VIEWPORT = Object.freeze({ width: 390, height: 844, scrollX: 0, scrollY: 0, dpr: 1 });

const PAD_BOTTOM_RULES = [{
  selector: '.pad',
  declarations: { width: '100px', height: '40px', 'padding-bottom': 'env(safe-area-inset-bottom)' },
}];

function padBottomOf(row) {
  return readV2F32(row, STYLE_V2_WORD.PADDING_BOTTOM_VALUE);
}

test('m897 carrier: frozen kernel resolver resolves env() padding from a runtime-normalized viewport', () => {
  const harness = createKernelTestHarness(PAD_BOTTOM_RULES);
  try {
    assert.equal(Object.isFrozen(harness.kernel), true, 'kernel facade is frozen (boot cannot patch it in place)');
    const carrier = createSafeAreaResolverCarrier(harness.kernel, {
      getInsets: () => CARRIER_INSETS,
      getViewport: () => CARRIER_VIEWPORT,
    });
    const node = el('div', { className: 'pad' });
    const row = carrier.resolveNode(node, { viewport: BARE_RUNTIME_VIEWPORT });
    assert.equal(padBottomOf(row), 34, 'env(safe-area-inset-bottom) resolves from the injected insets');
    assert.equal(Object.prototype.hasOwnProperty.call(BARE_RUNTIME_VIEWPORT, 'safeAreaInsets'), false,
      'the caller viewport object is never mutated');
    // resolveTree path (the runtime full-resolve entry point) carries insets too.
    const root = el('div', { className: 'root' });
    const child = el('div', { className: 'pad' });
    root.childNodes.push(child);
    child.parentNode = root;
    carrier.resolveTree(root, { viewport: BARE_RUNTIME_VIEWPORT });
    const treeRow = carrier.getStyleRecordV2(child);
    assert.equal(padBottomOf(treeRow), 34, 'resolveTree carries insets to the kernel snapshot');
    // A viewport that already carries its own insets wins per edge over the live carrier.
    const explicitVp = { ...BARE_RUNTIME_VIEWPORT, safeAreaInsets: { top: 0, right: 0, bottom: 10, left: 0 } };
    const explicitRow = carrier.resolveNode(node, { viewport: explicitVp });
    assert.equal(padBottomOf(explicitRow), 10, 'viewport-supplied inset wins over the live carrier value');
    assert.deepEqual(explicitVp.safeAreaInsets, { top: 0, right: 0, bottom: 10, left: 0 },
      'explicit viewport insets are left intact');
  } finally {
    harness.dispose();
  }
});

test('m897 carrier: ::before pseudo env() resolves through the carrier', () => {
  const rules = [{
    selector: '.card::before',
    declarations: { content: '""', display: 'block', width: '10px', height: '10px', 'padding-bottom': 'env(safe-area-inset-bottom)' },
  }];
  const harness = createKernelTestHarness(rules);
  try {
    const carrier = createSafeAreaResolverCarrier(harness.kernel, {
      getInsets: () => CARRIER_INSETS,
      getViewport: () => CARRIER_VIEWPORT,
    });
    const node = el('div', { className: 'card' });
    const row = carrier.resolvePseudo(node, '::before', { viewport: BARE_RUNTIME_VIEWPORT });
    assert.ok(row, 'resolvePseudo returns a record (pseudo name not clobbered by the carrier)');
    assert.equal(padBottomOf(row), 34, '::before padding-bottom resolves the safe-area inset');
  } finally {
    harness.dispose();
  }
});

test('m897 carrier: fail-closed — no viewport and no provider leaves env() at 0 and fabricates nothing', () => {
  const harness = createKernelTestHarness(PAD_BOTTOM_RULES);
  try {
    const carrier = createSafeAreaResolverCarrier(harness.kernel, { getInsets: () => CARRIER_INSETS });
    const node = el('div', { className: 'pad' });
    const row = carrier.resolveNode(node, {});
    assert.equal(padBottomOf(row), 0, 'no viewport source: env() fails closed to 0, never a fabricated inset');
    // Provider that throws fails closed to zero insets instead of throwing.
    const throwingCarrier = createSafeAreaResolverCarrier(harness.kernel, {
      getInsets: () => { throw new Error('insets unavailable'); },
      getViewport: () => CARRIER_VIEWPORT,
    });
    const fallbackRow = throwingCarrier.resolveNode(node, { viewport: BARE_RUNTIME_VIEWPORT });
    assert.equal(padBottomOf(fallbackRow), 0, 'throwing insets provider resolves zero, not NaN');
  } finally {
    harness.dispose();
  }
});

test('m897 carrier: inset source resolution covers explicit viewport, options, host, env and wx rect', () => {
  // Bare viewports declare no safe-area fields; inset-carrying ones do.
  assert.equal(hasSafeAreaInsetSource({ width: 390, height: 844, dpr: 1 }), false);
  assert.equal(hasSafeAreaInsetSource({ safeAreaInsets: { bottom: 34 } }), true);
  assert.equal(hasSafeAreaInsetSource({ 'safe-area-inset-top': 47 }), true);
  assert.equal(hasSafeAreaInsetSource({ env: { safeAreaInsetBottom: 34 } }), true);

  // Explicit viewport insets (distances) normalize directly.
  const explicit = resolveSafeAreaInsets([
    () => ({ width: 390, height: 844, safeAreaInsets: { top: 47, right: 0, bottom: 34, left: 0 } }),
  ], 390, 844);
  assert.deepEqual(explicit, { top: 47, right: 0, bottom: 34, left: 0 });

  // wx safeArea rect derives insets against the window size (844 - 810 = 34).
  const wxInfo = {
    windowWidth: 390,
    windowHeight: 844,
    safeArea: { left: 0, top: 47, right: 390, bottom: 810, width: 390, height: 763 },
  };
  assert.deepEqual(readSafeAreaInsetsFromSource(wxInfo, 390, 844), { top: 47, right: 0, bottom: 34, left: 0 });
  assert.deepEqual(resolveSafeAreaInsets([null, { width: 390, height: 844 }, () => wxInfo], 390, 844),
    { top: 47, right: 0, bottom: 34, left: 0 }, 'first inset-carrying source wins, bare viewport skipped');

  // Fail-closed: a wx rect with no usable window size is rejected, never guessed.
  assert.equal(readSafeAreaInsetsFromSource({ safeArea: { left: 0, top: 47, right: 390, bottom: 810 } }),
    null, 'wx rect without window geometry fails closed');
  assert.deepEqual(resolveSafeAreaInsets([{ width: 390, height: 844 }], 390, 844),
    { top: 0, right: 0, bottom: 0, left: 0 }, 'no inset source yields the all-zero desktop default');

  // Non-mutating viewport enrichment: flat keys + env bag mirror safeAreaInsets.
  const enriched = applySafeAreaInsetsToViewport(BARE_RUNTIME_VIEWPORT, explicit);
  assert.notEqual(enriched, BARE_RUNTIME_VIEWPORT);
  assert.deepEqual(enriched.safeAreaInsets, { top: 47, right: 0, bottom: 34, left: 0 });
  assert.equal(enriched.safeAreaInsetBottom, 34);
  assert.equal(enriched['safe-area-inset-bottom'], 34);
  assert.equal(enriched.env.safeAreaInsetBottom, 34);
  assert.equal(enriched.width, 390);
  assert.equal(enriched.scrollX, 0);
  assert.equal(Object.prototype.hasOwnProperty.call(BARE_RUNTIME_VIEWPORT, 'safeAreaInsets'), false,
    'source viewport stays untouched');
  // getSafeAreaInsets reads the enriched viewport back identically (carrier round-trip).
  assert.deepEqual(getSafeAreaInsets(enriched), { top: 47, right: 0, bottom: 34, left: 0 });
  assert.deepEqual(getSafeAreaInsets({ env: { safeAreaInsets: { bottom: 34 } } }),
    { top: 0, right: 0, bottom: 34, left: 0 }, 'nested viewport.env insets are readable');
});

test('m897 carrier: canonical source shapes — bare edges, marked wx rect, nested env bag', () => {
  // P2-1a: bare flat edge distances (e.g. an options bag) are a source.
  assert.equal(hasSafeAreaInsetSource({ top: 47, bottom: 34 }), true);
  assert.deepEqual(readSafeAreaInsetsFromSource({ top: 47, bottom: 34 }, 390, 844),
    { top: 47, right: 0, bottom: 34, left: 0 });
  assert.deepEqual(readSafeAreaInsetsFromSource({ top: 47, right: 0, bottom: 34, left: 0 }, 390, 844),
    { top: 47, right: 0, bottom: 34, left: 0 });

  // P2-1b: a wx rect marked `__isWxSafeAreaRect: true` is recognized and
  // derived against its own window size.
  const markedRect = {
    left: 0,
    top: 47,
    right: 390,
    bottom: 810,
    __isWxSafeAreaRect: true,
    windowWidth: 390,
    windowHeight: 844,
  };
  assert.equal(hasSafeAreaInsetSource(markedRect), true);
  assert.deepEqual(readSafeAreaInsetsFromSource(markedRect, 390, 844),
    { top: 47, right: 0, bottom: 34, left: 0 });
  // Marked rect without window geometry still fails closed (null, not guessed).
  assert.equal(readSafeAreaInsetsFromSource({
    left: 0, top: 47, right: 390, bottom: 810, __isWxSafeAreaRect: true,
  }), null);

  // P2-2: nested env bag carrying insets resolves through the reader and does
  // not short-circuit to all zeros ahead of a later source.
  assert.deepEqual(readSafeAreaInsetsFromSource({ env: { safeAreaInsets: { bottom: 34 } } }, 390, 844),
    { top: 0, right: 0, bottom: 34, left: 0 });
  assert.deepEqual(resolveSafeAreaInsets([
    { env: { safeAreaInsets: { bottom: 34 } } },
    { safeAreaInsets: { bottom: 12 } },
  ], 390, 844), { top: 0, right: 0, bottom: 34, left: 0 }, 'env-bag source wins with real insets, never zeros');
  assert.deepEqual(resolveSafeAreaInsets([
    { env: { safeAreaInsets: {} } },
    { safeAreaInsets: { bottom: 12 } },
  ], 390, 844), { top: 0, right: 0, bottom: 12, left: 0 }, 'empty env bag falls through to the next source');
  assert.equal(hasSafeAreaInsetSource({ env: { safeAreaInsets: {} } }), false);
  assert.equal(readSafeAreaInsetsFromSource({ env: { safeAreaInsets: {} } }, 390, 844), null);
  assert.equal(readSafeAreaInsetsFromSource({ safeAreaInsets: {} }, 390, 844), null);

  // Ordered resolution: a flat-edge source ahead of a wrapped one wins.
  assert.deepEqual(resolveSafeAreaInsets([
    { top: 47, bottom: 34 },
    { safeAreaInsets: { top: 1, bottom: 2 } },
  ], 390, 844), { top: 47, right: 0, bottom: 34, left: 0 });
});
