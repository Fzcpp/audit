// M421 tests: formal env manifest builder (pure Node, no browser/fs/lock).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M1_FORMAL_ENV_MANIFEST_BUILDER,
  M1_FORMAL_ENV_MANIFEST_BUILDER_ALLOWED_KEYS,
  M1_FORMAL_ENV_MANIFEST_BUILDER_FORBIDDEN_KEYS,
  M1_FORMAL_ENV_MANIFEST_BUILDER_KIND,
  M1_FORMAL_ENV_MANIFEST_BUILDER_SCHEMA_VERSION,
  M1_FORMAL_ENV_MANIFEST_BUILDER_TOOL,
  M1_FORMAL_DPRS,
  M1_FORMAL_VIEWPORT,
  buildM1FormalEnvManifest,
} from '../../tools/m1/formal-env-manifest-builder.mjs';
import { validateM1FormalEnvManifest } from '../../tools/m1/formal-env-manifest.mjs';
import {
  assertDeepFrozen,
  cloneJson,
  makeEnvFacts,
} from './m421-helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const BUILDER_PATH = path.join(AUDIT_DIR, 'tools', 'm1', 'formal-env-manifest-builder.mjs');

test('m421 env builder: pure JS module (no node imports/fs/browser/lock), LF-only, locked constants', () => {
  const source = fs.readFileSync(BUILDER_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'must be LF-only');
  assert.equal(/from\s+['"]node:/.test(source), false, 'builder 必须为纯 JS（不得 import node:*）');
  assert.equal(/\brequire\s*\(/.test(source), false, '不得使用 require');
  assert.equal(/\bwriteFile|\bappendFile|\bmkdir|\brenameSync|\bunlinkSync|\brmSync|\bcopyFileSync/.test(source), false, '不得写盘');
  assert.equal(/\bchild_process\b|\bplaywright\b|\bpuppeteer\b|\.launch\s*\(/.test(source), false, '不得启动浏览器/子进程');
  assert.equal(/chrome\.lock/.test(source), false, '不得触碰 chrome.lock');
  assert.equal(/\bprocess\.env\b|\bprocess\.exit\b/.test(source), false, '不得读取 env 或退出进程');

  assert.equal(M1_FORMAL_ENV_MANIFEST_BUILDER_SCHEMA_VERSION, 'audit-m1-formal-env-manifest-builder/1');
  assert.equal(M1_FORMAL_ENV_MANIFEST_BUILDER_KIND, 'audit-m1-formal-env-manifest-builder');
  assert.equal(M1_FORMAL_ENV_MANIFEST_BUILDER_TOOL, 'audit-m1-formal-env-manifest-builder');
  assert.equal(M1_FORMAL_ENV_MANIFEST_BUILDER.targetManifestSchemaVersion, 'audit-m1-formal-env-manifest/1');
  assert.deepEqual({ ...M1_FORMAL_VIEWPORT }, { width: 390, height: 844 });
  assert.deepEqual([...M1_FORMAL_DPRS], [1, 2]);
  assert.equal(M1_FORMAL_ENV_MANIFEST_BUILDER.chromeMajor, 159);
  assert.equal(M1_FORMAL_ENV_MANIFEST_BUILDER.osPlatform, 'win32');
  assert.ok(M1_FORMAL_ENV_MANIFEST_BUILDER_ALLOWED_KEYS.includes('dprs'));
  assert.ok(M1_FORMAL_ENV_MANIFEST_BUILDER_FORBIDDEN_KEYS.includes('thresholds'));
  assert.ok(M1_FORMAL_ENV_MANIFEST_BUILDER_FORBIDDEN_KEYS.includes('windowPolicy'));
  assert.ok(M1_FORMAL_ENV_MANIFEST_BUILDER_FORBIDDEN_KEYS.includes('outerMeta'));
  assert.ok(Object.isFrozen(M1_FORMAL_ENV_MANIFEST_BUILDER));
  assert.ok(Object.isFrozen(M1_FORMAL_ENV_MANIFEST_BUILDER_ALLOWED_KEYS));
  assert.ok(Object.isFrozen(M1_FORMAL_ENV_MANIFEST_BUILDER_FORBIDDEN_KEYS));
});

test('m421 env builder: builds canonical audit-m1-formal-env-manifest/1 from compliant win32 Chrome 159 AMD D3D11 facts', () => {
  const facts = makeEnvFacts();
  const snapshot = cloneJson(facts);
  const result = buildM1FormalEnvManifest(facts);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.errors, []);
  assertDeepFrozen(result);
  assert.deepEqual(facts, snapshot, '不得修改调用方输入');
  assert.equal(result.manifest.os.platform, 'win32');
  assert.equal(result.manifest.os.arch, 'x64');
  assert.equal(result.manifest.chrome.version, '159.0.8154.113');
  assert.equal(result.manifest.chrome.headless, true);
  assert.match(result.manifest.gpu.unmaskedRenderer, /AMD/);
  assert.match(result.manifest.gpu.unmaskedRenderer, /D3D11/);
  assert.deepEqual(result.manifest.viewport, { width: 390, height: 844 });
  assert.deepEqual(result.manifest.dprs, [1, 2]);
  assert.equal(Array.isArray(result.manifest.fonts), true);
  assert.equal(result.manifest.fonts.length, 2);
  assert.equal(result.derived.chromeMajor, 159);
  assert.equal(result.derived.osPlatform, 'win32');
  assert.match(result.derived.gpuText, /AMD/);
  assert.deepEqual(result.derived.viewport, { width: 390, height: 844 });
  assert.deepEqual(result.derived.dprs, [1, 2]);

  // Re-validates cleanly with the M253 single-source validator.
  const check = validateM1FormalEnvManifest(result.manifest);
  assert.equal(check.ok, true, JSON.stringify(check.errors));

  // Output is an independent copy: mutating input afterwards must not leak in.
  facts.os.platform = 'linux';
  facts.gpu.unmaskedRenderer = 'SwiftShader';
  assert.equal(result.manifest.os.platform, 'win32');
  assert.match(result.manifest.gpu.unmaskedRenderer, /AMD/);
  assert.equal(Object.isFrozen(result.manifest), true);
  assert.equal(Object.isFrozen(result.manifest.os), true);
});

test('m421 env builder: rejects every non-compliant environment fact table (fail-closed with structured errors)', () => {
  const cases = [
    {
      label: 'remote Linux platform',
      mutate: (f) => { f.os = { platform: 'linux', arch: 'x64' }; f.chrome.version = '159.0.8154.113'; },
      expectPath: 'os.platform',
      expectCode: 'env-mismatch',
    },
    {
      label: 'remote Chromium 140',
      mutate: (f) => { f.chrome.version = '140.0.7339.16'; },
      expectPath: 'chrome.version',
      expectCode: 'env-mismatch',
    },
    {
      label: 'SwiftShader GPU',
      mutate: (f) => { f.gpu.unmaskedRenderer = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)'; },
      expectPath: 'gpu',
      expectCode: 'env-mismatch',
    },
    {
      label: 'missing AMD marker',
      mutate: (f) => {
        f.gpu = {
          vendor: 'Google Inc. (Intel)',
          unmaskedVendor: 'Google Inc. (Intel)',
          renderer: 'WebKit WebGL',
          unmaskedRenderer: 'ANGLE (Intel, Intel(R) UHD Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)',
        };
      },
      expectPath: 'gpu',
      expectCode: 'env-mismatch',
    },
    {
      label: 'missing D3D11 marker',
      mutate: (f) => { f.gpu.unmaskedRenderer = 'ANGLE (AMD, AMD Radeon(TM) Graphics)'; },
      expectPath: 'gpu',
      expectCode: 'env-mismatch',
    },
    {
      label: 'Vulkan forbidden marker',
      mutate: (f) => { f.gpu.unmaskedRenderer = 'ANGLE (AMD, AMD Radeon Direct3D11, Vulkan)'; },
      expectPath: 'gpu',
      expectCode: 'env-mismatch',
    },
    {
      label: 'wrong viewport height',
      mutate: (f) => { f.viewport = { width: 390, height: 845 }; },
      expectPath: 'viewport',
      expectCode: 'viewport-mismatch',
    },
    {
      label: 'single DPR',
      mutate: (f) => { f.dprs = [1]; },
      expectPath: 'dprs',
      expectCode: 'dpr-mismatch',
    },
    {
      label: 'extra DPR',
      mutate: (f) => { f.dprs = [1, 2, 3]; },
      expectPath: 'dprs',
      expectCode: 'dpr-mismatch',
    },
    {
      label: 'duplicate DPR',
      mutate: (f) => { f.dprs = [1, 1, 2]; },
      expectPath: 'dprs',
      expectCode: 'dpr-mismatch',
    },
    {
      label: 'missing fonts fingerprint',
      mutate: (f) => { delete f.fonts; },
      expectPath: 'fonts',
      expectCode: 'missing-field',
      validatorOnly: true,
    },
    {
      label: 'empty fonts array',
      mutate: (f) => { f.fonts = []; },
      expectPath: 'fonts',
      expectCode: 'missing-field',
    },
    {
      label: 'malformed fonts entry',
      mutate: (f) => { f.fonts = [{ weight: 400 }]; },
      expectPath: 'fonts[0]',
      expectCode: 'invalid-type',
    },
    {
      label: 'fonts non-array',
      mutate: (f) => { f.fonts = 'Noto Sans SC'; },
      expectPath: 'fonts',
      expectCode: 'invalid-type',
    },
    {
      label: 'missing chrome version',
      mutate: (f) => { delete f.chrome.version; },
      expectPath: 'chrome.version',
      expectCode: 'missing-field',
    },
    {
      label: 'missing os platform',
      mutate: (f) => { delete f.os.platform; },
      expectPath: 'os.platform',
      expectCode: 'missing-field',
    },
    {
      label: 'missing gpu section',
      mutate: (f) => { delete f.gpu; },
      expectPath: 'gpu',
      expectCode: 'missing-field',
    },
    {
      label: 'non-finite viewport width',
      mutate: (f) => { f.viewport = { width: Number.NaN, height: 844 }; },
      expectPath: 'viewport.width',
      expectCode: 'invalid-type',
    },
    {
      label: 'invalid headless type',
      mutate: (f) => { f.chrome.headless = 'yes'; },
      expectPath: 'chrome.headless',
      expectCode: 'invalid-type',
    },
    {
      label: 'unknown top-level field',
      mutate: (f) => { f.unexpected = true; },
      expectPath: 'unexpected',
      expectCode: 'unexpected-field',
    },
  ];

  for (const testCase of cases) {
    const facts = makeEnvFacts();
    testCase.mutate(facts);
    const result = buildM1FormalEnvManifest(facts);
    assert.equal(result.ok, false, `${testCase.label}: ok 必须 false`);
    assert.equal(result.manifest, null, `${testCase.label}: manifest 必须 null`);
    assertDeepFrozen(result);
    const found = result.errors.some((e) => e.path === testCase.expectPath && e.code === testCase.expectCode);
    assert.ok(
      found,
      `${testCase.label}: 期望错误 ${testCase.expectPath}/${testCase.expectCode}，实际 ${JSON.stringify(result.errors)}`,
    );
  }
});

test('m421 env builder: rejects threshold/window-policy/outerMeta smuggling keys', () => {
  for (const key of ['thresholds', 'windowPolicy', 'policy', 'outerMeta', 'windowValid', 'exclusiveWindow', 'probeBaseline']) {
    const facts = { ...makeEnvFacts(), [key]: { coldMountFrameMs: 999 } };
    const result = buildM1FormalEnvManifest(facts);
    assert.equal(result.ok, false, key);
    assert.equal(result.manifest, null, key);
    assert.ok(result.errors.some((e) => e.code === 'forbidden-key' && e.path === key), `${key}: ${JSON.stringify(result.errors)}`);
  }
});

test('m421 env builder: hostile inputs and bad options never throw (getters/class/null/array/NaN)', () => {
  const throwing = {};
  Object.defineProperty(throwing, 'os', {
    enumerable: true,
    get() { throw new Error('getter boom'); },
  });
  const throwingResult = buildM1FormalEnvManifest(throwing);
  assert.equal(throwingResult.ok, false);
  assert.equal(throwingResult.manifest, null);
  assert.ok(throwingResult.errors.some((e) => e.code === 'unreadable-field'));

  const classFacts = new (class Env { constructor() { Object.assign(this, makeEnvFacts()); } })();
  for (const [label, input] of [
    ['null', null],
    ['array', []],
    ['string', 'win32'],
    ['class instance', classFacts],
    ['Object.create(null)', Object.assign(Object.create(null), makeEnvFacts())],
  ]) {
    const res = buildM1FormalEnvManifest(input);
    assert.equal(res.ok, false, label);
    assert.equal(res.manifest, null, label);
    assert.ok(res.errors.length > 0, label);
    assertDeepFrozen(res);
  }

  const badOption = buildM1FormalEnvManifest(makeEnvFacts(), { requireFontFingerprint: 'yes' });
  assert.equal(badOption.ok, false);
  assert.ok(badOption.errors.some((e) => e.path === 'options.requireFontFingerprint'));
  const unknownOption = buildM1FormalEnvManifest(makeEnvFacts(), { thresholds: {} });
  assert.equal(unknownOption.ok, false);
  assert.ok(unknownOption.errors.some((e) => e.code === 'unexpected-option'));
});

test('m421 env builder: fontFingerprint and optional metadata variants are preserved; requireFontFingerprint=false warns', () => {
  const facts = makeEnvFacts();
  delete facts.fonts;
  facts.fontFingerprint = 'sha256:fonts-159';
  facts.dprReadbacks = { 1: { devicePixelRatio: 1, renderScale: 1 }, 2: { devicePixelRatio: 2, renderScale: 2 } };
  facts.webgl2 = true;
  facts.userAgent = 'Mozilla/5.0 Chrome/159.0.8154.113';
  facts.platform = 'Win32';
  const result = buildM1FormalEnvManifest(facts);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.manifest.fontFingerprint, 'sha256:fonts-159');
  assert.deepEqual(result.manifest.dprReadbacks, facts.dprReadbacks);
  assert.equal(result.manifest.webgl2, true);
  assert.equal(result.manifest.userAgent, facts.userAgent);
  assert.equal(result.manifest.platform, 'Win32');
  assert.equal(validateM1FormalEnvManifest(result.manifest).ok, true);

  const objectFingerprint = makeEnvFacts();
  delete objectFingerprint.fonts;
  objectFingerprint.fontFingerprint = { families: ['Noto Sans SC'], hash: 'abc' };
  const objResult = buildM1FormalEnvManifest(objectFingerprint);
  assert.equal(objResult.ok, true, JSON.stringify(objResult.errors));
  assert.deepEqual(objResult.manifest.fontFingerprint, objectFingerprint.fontFingerprint);

  const noFonts = makeEnvFacts();
  delete noFonts.fonts;
  const referenceOnly = buildM1FormalEnvManifest(noFonts, { requireFontFingerprint: false });
  assert.equal(referenceOnly.ok, true, JSON.stringify(referenceOnly.errors));
  assert.ok(referenceOnly.warnings.some((w) => w.includes('字体指纹')));
});

test('m421 env builder: accepts fonts with official-golden metadata shape and canonicalizes dpr order', () => {
  const facts = makeEnvFacts();
  facts.dprs = [2, 1];
  facts.fonts = [{
    fontKey: 'm335-clash-royale-css-fonts',
    families: { ui: ['Noto Sans SC'] },
    loadedFamilies: ['Noto Sans SC'],
    source: 'fixture',
  }];
  const result = buildM1FormalEnvManifest(facts);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.manifest.dprs, [1, 2]);
  assert.equal(result.manifest.fonts[0].fontKey, 'm335-clash-royale-css-fonts');
});
