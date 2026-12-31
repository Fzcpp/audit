// Phase F (R-4b): offline baker keyframes collection, sync site bake, and
// keyframes sidecar parity against runtime text compilation.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  bakeCssTextsToPrecompiled,
  bakeCssTextsToPrecompiledTable,
  bakeGameSiteRules,
  bakeGameSiteRulesSync,
  scanHtmlCssSources,
} from '../../tools/air-compiler/bake-rules.mjs';
import { compileCssTextsToRules } from './css-text-test-helper.mjs';
import { keyframesLookupOf } from '../../src/air-runtime/render-plan-anim-records.mjs';
import { sampleAnimatedStyle } from '../../src/air-runtime/render-plan-anim-records.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const coreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(fs.readFileSync(CORE_WASM_URL))),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({ exports: coreExports, memory: coreExports.memory });
const VALUE_CORE_PROVIDER = () => valueCoreAdapter;
let priorValueCoreProvider = null;

before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(VALUE_CORE_PROVIDER);
});

after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});

function withValueCoreProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

const KEYFRAMES_CSS = [
  '@keyframes fade { from { opacity: 0; } to { opacity: 1; } }',
  '@-webkit-keyframes slide { from { -webkit-transform: translateX(0px); } to { transform: translateX(10px); } }',
  '@keyframes override { from { opacity: 0; } to { opacity: 0.5; } }',
  '.a { width: 10px; height: 10px; animation: fade 2s linear; }',
  '@media (min-width: 600px) {',
  '  @keyframes pulse { 0% { opacity: 0.25; } 100% { opacity: 0.75; } }',
  '  .b { width: 20px; }',
  '}',
].join('\n');

test('Phase F R-4b: bake result collects @keyframes in source order and matches compileCssTextsToRules keyframes', () => {
  const baked = bakeCssTextsToPrecompiledTable([KEYFRAMES_CSS]);
  const compiled = compileCssTextsToRules([KEYFRAMES_CSS]);
  assert.equal(baked.keyframesCount, baked.keyframes.length);
  assert.equal(baked.keyframesCount, 4);
  assert.deepEqual(baked.keyframes, compiled.keyframes, 'sidecar blocks equal runtime compiled keyframes');
  assert.deepEqual(baked.keyframes.map((b) => b.name), ['fade', 'slide', 'override', 'pulse']);
  // Diagnostics still count keyframes as not representable in APR1 rules.
  assert.ok(baked.diagnostics.some((d) => String(d.reason).includes('@keyframes')));
  assert.equal(baked.skippedCount, baked.diagnostics.length);

  // JSON round-trip preserves the exact frame data and sampling parity.
  const sidecar = JSON.parse(JSON.stringify(baked.keyframes));
  assert.deepEqual(sidecar, compiled.keyframes);
  const keyframesOf = keyframesLookupOf(compiled.keyframes);
  const style = { opacity: 1, animation: 'fade 2s linear' };
  const sampledAt = (timeMs) => withValueCoreProvider(valueCoreAdapter, () => ({
    text: sampleAnimatedStyle({ style, keyframesOf, timeMs }),
    sidecar: sampleAnimatedStyle({ style, keyframesOf: sidecar, timeMs }),
  }));
  for (const timeMs of [0, 250, 500, 1000, 1500]) {
    const { text: textSampled, sidecar: sidecarSampled } = sampledAt(timeMs);
    assert.ok(textSampled && sidecarSampled);
    assert.ok(Math.abs(textSampled.opacity - sidecarSampled.opacity) <= 1e-6, `opacity parity at ${timeMs}`);
  }
  assert.equal(getValueCoreAdapterProvider(), VALUE_CORE_PROVIDER, 'value core provider restored after sampling');
});

test('Phase F R-4b: keyframes with malformed/empty frames are excluded by the baker keyframes filter', () => {
  const css = [
    '@keyframes emptyFrame { from { opacity: 0; } to { } }',
    '@keyframes good { from { opacity: 0; } to { opacity: 1; } }',
    '.a { animation: good 1s linear; }',
  ].join('\n');
  const baked = bakeCssTextsToPrecompiledTable([css]);
  const compiled = compileCssTextsToRules([css]);
  // The baker's keyframes filter drops blocks whose frames carry no
  // declarations (CSS keyframes with an empty frame are invalid), leaving only
  // the well-formed `good` block; `compiled.keyframes` still lists both.
  assert.equal(compiled.keyframes.length, 2);
  assert.deepEqual(baked.keyframes, [{
    name: 'good',
    frames: [
      { offset: 0, declarations: { opacity: '0' } },
      { offset: 1, declarations: { opacity: '1' } },
    ],
  }]);
  assert.deepEqual(baked.keyframes.map((b) => b.name), ['good']);

  // Property aliases normalize exactly like the keyframes sidecar.
  const aliasCss = '@keyframes wrapAlias { from { word-wrap: normal; } to { word-wrap: break-word; } }';
  const aliasBaked = bakeCssTextsToPrecompiledTable([aliasCss]);
  assert.deepEqual(aliasBaked.keyframes[0], {
    name: 'wrapAlias',
    frames: [
      { offset: 0, declarations: { 'overflow-wrap': 'normal' } },
      { offset: 1, declarations: { 'overflow-wrap': 'break-word' } },
    ],
  });
  assert.deepEqual(Object.keys(aliasBaked.keyframes[0].frames[0].declarations), ['overflow-wrap']);
});

test('offline baker self-binds value-core adapter when global provider is unbound (CLI standalone contract)', () => {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(null);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phasef-unbound-'));
  try {
    const site = path.join(tmp, 'site');
    fs.mkdirSync(site, { recursive: true });
    fs.writeFileSync(path.join(site, 'index.html'), [
      '<!doctype html><html><head><style>',
      '@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }',
      '.box { animation: spin 1s linear infinite; }',
      '</style></head><body><div class="box">x</div></body></html>',
    ].join('\n'));
    assert.equal(getValueCoreAdapterProvider(), null, 'provider must start unbound');
    const baked = bakeGameSiteRulesSync({ siteDir: site });
    assert.equal(baked.keyframesCount, 1);
    assert.equal(baked.keyframes.length, 1);
    assert.equal(baked.keyframes[0].name, 'spin');
    assert.equal(baked.keyframes[0].frames.length, 2);
    assert.equal(baked.keyframes[0].frames[0].offset, 0);
    assert.equal(baked.keyframes[0].frames[1].offset, 1);
    assert.equal(baked.keyframes[0].frames[0].declarations.transform, 'rotate(0deg)');
    assert.equal(baked.keyframes[0].frames[1].declarations.transform, 'rotate(360deg)');
    assert.ok(baked.ruleCount >= 1, 'animation rule should be baked');
    assert.equal(getValueCoreAdapterProvider(), null, 'offline baker must restore unbound provider state');
  } finally {
    setValueCoreAdapterProvider(previous ?? null);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test('Phase F R-4b: sync site bake equals async bake (bytes, manifest, keyframes) and export scanner is deterministic', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phasef-bake-'));
  try {
    const site = path.join(tmp, 'site');
    fs.mkdirSync(site, { recursive: true });
    fs.writeFileSync(path.join(site, 'index.html'), [
      '<html><head>',
      '<style>#a { width: 10px; } @keyframes fade { from { opacity: 0; } to { opacity: 1; } }</style>',
      '<link rel="stylesheet" href="theme.css">',
      '</head><body><div id="a"></div></body></html>',
    ].join('\n'));
    fs.writeFileSync(path.join(site, 'theme.css'), '.c { height: 20px; }\n@keyframes spin { from { opacity: 0; } to { opacity: 1; } }');

    const sync = bakeGameSiteRulesSync({ siteDir: site });
    const asyncResult = await bakeGameSiteRules({ siteDir: site });
    assert.deepEqual(sync.bytes, asyncResult.bytes);
    assert.deepEqual(sync.manifest, asyncResult.manifest);
    assert.deepEqual(sync.keyframes, asyncResult.keyframes);
    assert.equal(sync.keyframesCount, 2);
    assert.equal(sync.manifest.keyframesCount, 2);
    assert.equal(sync.keyframesCount, sync.keyframes.length);
    assert.equal(sync.manifest.sourceCssSha256.length, 64);
    assert.equal(sync.sourceCssSha256, sync.manifest.sourceCssSha256);
    assert.deepEqual(sync.keyframes.map((b) => b.name), ['fade', 'spin']);

    const scanned = scanHtmlCssSources(fs.readFileSync(path.join(site, 'index.html'), 'utf8'));
    assert.equal(scanned.length, 2);
    assert.equal(scanned[0].kind, 'inline');
    assert.equal(scanned[1].kind, 'external');
    assert.equal(scanned[1].href, 'theme.css');

    // bakeCssTextsToPrecompiled byte output is unchanged by keyframes collection.
    const bytes = await bakeCssTextsToPrecompiled(['.x { width: 10px; }']);
    assert.equal(bytes instanceof Uint8Array, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});
