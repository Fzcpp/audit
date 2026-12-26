// M427 tests: M2 formal environment manifest builder (aligned with
// M2_FORMAL_ENV_RULES / M364 prepareWindow / M354 env rules; pure JS, no
// browser/lock/reports writes).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M2_FORMAL_ENV_MANIFEST_ALLOWED_KEYS,
  M2_FORMAL_ENV_MANIFEST_BUILDER,
  M2_FORMAL_ENV_MANIFEST_BUILDER_KIND,
  M2_FORMAL_ENV_MANIFEST_BUILDER_SCHEMA_VERSION,
  M2_FORMAL_ENV_MANIFEST_BUILDER_TOOL,
  M2_FORMAL_ENV_MANIFEST_FORBIDDEN_KEYS,
  M2_FORMAL_ENV_OPTIONAL_SECTIONS,
  M2_FORMAL_ENV_REQUIRED_SECTIONS,
  buildM2FormalEnvManifest,
} from '../../tools/m2/formal-env-manifest-builder.mjs';
import {
  M2_FORMAL_ENV_RULES,
} from '../../tools/m2/formal-gate-schema.mjs';
import { createM2FormalWindowDrivers } from '../../tools/m2/formal-window-drivers.mjs';
import { buildAuditBundleBinding } from '../../tools/m2/audit-bundle-binding.mjs';
import {
  BUNDLE_FILES,
  BUNDLE_ROLES,
  SYNTHETIC_DISCLAIMER,
  assertDeepFrozen,
  cloneJson,
  makeEnvFacts,
} from './m427-helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const BUILDER_PATH = path.join(AUDIT_DIR, 'tools', 'm2', 'formal-env-manifest-builder.mjs');

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function buildCompliant(overrides = {}) {
  const facts = makeEnvFacts(overrides);
  const built = buildM2FormalEnvManifest(facts);
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  return built;
}

test('m427 env builder: pure JS module (no node imports/fs/browser/lock), LF-only, rules sourced from M2_FORMAL_ENV_RULES', () => {
  const source = fs.readFileSync(BUILDER_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'formal-env-manifest-builder.mjs 必须为纯 LF');
  assert.equal(/\bfrom\s+['"]node:/.test(source), false, '不得导入 node:* 内置模块（纯 JS）');
  assert.equal(/\brequire\s*\(/.test(source), false, '不得使用 require');
  assert.equal(/\bwriteFileSync\b|\bmkdirSync\b|\bopenSync\b|\bunlinkSync\b|\brmSync\b/.test(source), false, '不得写盘/建锁/删文件');
  assert.equal(/\bplaywright\b|\bpuppeteer\b|\.launch\s*\(/.test(source), false, '不得启动浏览器');
  assert.equal(/\bnew Function\b|\beval\s*\(/.test(source), false, '不得动态求值');
  assert.ok(source.includes("from './formal-gate-schema.mjs'"), '必须从 M2 schema 读取规则单一事实源');
  assert.ok(source.includes('M2_FORMAL_ENV_RULES'), '必须引用 M2_FORMAL_ENV_RULES');

  assert.equal(M2_FORMAL_ENV_MANIFEST_BUILDER_SCHEMA_VERSION, 'audit-m2-formal-env-manifest-builder/1');
  assert.equal(M2_FORMAL_ENV_MANIFEST_BUILDER_KIND, 'audit-m2-formal-env-manifest-builder');
  assert.equal(M2_FORMAL_ENV_MANIFEST_BUILDER_TOOL, 'audit-m2-formal-env-manifest-builder');
  assert.deepEqual([...M2_FORMAL_ENV_REQUIRED_SECTIONS], ['os', 'chrome', 'gpu', 'git', 'wasm']);
  assert.deepEqual([...M2_FORMAL_ENV_OPTIONAL_SECTIONS], ['bundles']);
  assert.equal(M2_FORMAL_ENV_MANIFEST_BUILDER.osPlatform, M2_FORMAL_ENV_RULES.osPlatform);
  assert.equal(M2_FORMAL_ENV_MANIFEST_BUILDER.chromeMajor, M2_FORMAL_ENV_RULES.chromeMajor);
  assert.deepEqual([...M2_FORMAL_ENV_MANIFEST_BUILDER.gpuRequiredSubstrings], [...M2_FORMAL_ENV_RULES.gpuRequiredSubstrings]);
  assert.deepEqual([...M2_FORMAL_ENV_MANIFEST_BUILDER.gpuForbiddenSubstrings], [...M2_FORMAL_ENV_RULES.gpuForbiddenSubstrings]);
  assert.equal(M2_FORMAL_ENV_RULES.osPlatform, 'win32');
  assert.equal(M2_FORMAL_ENV_RULES.chromeMajor, 159);
  assert.ok(M2_FORMAL_ENV_MANIFEST_ALLOWED_KEYS.includes('envFacts') === false);
  assert.ok(M2_FORMAL_ENV_MANIFEST_FORBIDDEN_KEYS.includes('pass'));
  assert.ok(M2_FORMAL_ENV_MANIFEST_FORBIDDEN_KEYS.includes('thresholds'));
  assert.ok(M2_FORMAL_ENV_MANIFEST_FORBIDDEN_KEYS.includes('outerMeta'));
  assert.ok(Object.isFrozen(M2_FORMAL_ENV_MANIFEST_BUILDER));
  assertDeepFrozen(M2_FORMAL_ENV_MANIFEST_BUILDER);
});

test('m427 env builder: builds canonical manifest from compliant win32 Chrome 159 AMD D3D11 facts', () => {
  const facts = makeEnvFacts();
  facts.os = { platform: 'win32', arch: 'x64' };
  facts.chrome = { version: '159.0.8154.113', headless: false };
  facts.git = {
    sha: '0123456789abcdef0123456789abcdef01234567',
    typoraBaselineSha: '89abcdef0123456789abcdef0123456789abcdef',
    gameSha: 'fedcba9876543210fedcba9876543210fedcba98',
  };
  facts.bundles = { runtimeSha256: SHA_A, compatSha256: SHA_B };
  facts.userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/159.0.8154.113';
  facts.notes = { synthetic: true, items: [1, 2, 3] };
  const before = cloneJson(facts);
  const built = buildM2FormalEnvManifest(facts);
  assertDeepFrozen(built);
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  assert.deepEqual(built.errors, []);
  assert.deepEqual(facts, before, '输入不得被修改');
  assert.deepEqual(built.manifest, {
    os: { platform: 'win32', arch: 'x64' },
    chrome: { version: '159.0.8154.113', headless: false },
    gpu: before.gpu,
    git: before.git,
    wasm: before.wasm,
    bundles: { runtimeSha256: SHA_A, compatSha256: SHA_B },
    userAgent: before.userAgent,
    fixture: SYNTHETIC_DISCLAIMER,
    notes: { synthetic: true, items: [1, 2, 3] },
  });
  assert.deepEqual(built.derived, {
    osPlatform: 'win32',
    chromeVersion: '159.0.8154.113',
    chromeMajor: 159,
    gpuText: `${before.gpu.unmaskedRenderer} ${before.gpu.renderer} ${before.gpu.vendor}`,
    bundlesBound: true,
  });
  assert.notEqual(built.manifest, facts, '输出必须是独立副本');
  assert.notEqual(built.manifest.gpu, facts.gpu);
});

test('m427 env builder: rejects every non-compliant environment fact table (fail-closed with structured errors)', () => {
  const cases = [
    ['os.platform linux', (f) => { f.os.platform = 'linux'; }, 'os.platform', 'env-rule-mismatch'],
    ['os.platform darwin', (f) => { f.os.platform = 'darwin'; }, 'os.platform', 'env-rule-mismatch'],
    ['os missing', (f) => { delete f.os; }, 'os', 'missing-field'],
    ['os not object', (f) => { f.os = 'win32'; }, 'os', 'invalid-type'],
    ['os.arch empty', (f) => { f.os.arch = ''; }, 'os.arch', 'invalid-type'],
    ['chrome not four-part', (f) => { f.chrome.version = '159.0.8154'; }, 'chrome.version', 'invalid-value'],
    ['chrome major 158', (f) => { f.chrome.version = '158.0.8154.113'; }, 'chrome.version', 'env-rule-mismatch'],
    ['chrome major 160', (f) => { f.chrome.version = '160.0.0.0'; }, 'chrome.version', 'env-rule-mismatch'],
    ['chrome missing', (f) => { delete f.chrome; }, 'chrome', 'missing-field'],
    ['chrome headless not boolean', (f) => { f.chrome.headless = 'yes'; }, 'chrome.headless', 'invalid-type'],
    ['gpu missing AMD', (f) => { f.gpu = { vendor: 'Google Inc.', renderer: 'WebKit WebGL', unmaskedRenderer: 'ANGLE (NVIDIA Direct3D11, D3D11)' }; }, 'gpu', 'env-rule-mismatch'],
    ['gpu missing D3D11', (f) => { f.gpu = { vendor: 'Google Inc. (AMD)', renderer: 'WebKit WebGL', unmaskedRenderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11)' }; }, 'gpu', 'env-rule-mismatch'],
    ['gpu SwiftShader', (f) => { f.gpu.unmaskedRenderer = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)'; }, 'gpu', 'env-rule-mismatch'],
    ['gpu lower-case linux marker', (f) => { f.gpu.vendor = 'Linux Community (AMD)'; }, 'gpu', 'env-rule-mismatch'],
    ['gpu LLVMPipe', (f) => { f.gpu.renderer = 'llvmpipe (LLVM 15.0, 256 bits) AMD D3D11'; }, 'gpu', 'env-rule-mismatch'],
    ['gpu Vulkan (case-insensitive)', (f) => { f.gpu.vendor = 'Google Inc. (AMD) vulkan'; }, 'gpu', 'env-rule-mismatch'],
    ['gpu no renderer', (f) => { f.gpu = { vendor: 'Google Inc. (AMD)' }; }, 'gpu', 'missing-field'],
    ['gpu vendor empty', (f) => { f.gpu.vendor = ''; }, 'gpu.vendor', 'invalid-type'],
    ['gpu missing', (f) => { delete f.gpu; }, 'gpu', 'missing-field'],
    ['git sha too short', (f) => { f.git.sha = 'abc123'; }, 'git.sha', 'invalid-value'],
    ['git sha non-hex', (f) => { f.git.sha = 'z'.repeat(40); }, 'git.sha', 'invalid-value'],
    ['git missing', (f) => { delete f.git; }, 'git', 'missing-field'],
    ['git typoraBaselineSha bad', (f) => { f.git.typoraBaselineSha = 'xyz'; }, 'git.typoraBaselineSha', 'invalid-value'],
    ['git gameSha bad', (f) => { f.git.gameSha = 'x'.repeat(40); }, 'git.gameSha', 'invalid-value'],
    ['wasm layout sha short', (f) => { f.wasm.layoutKernelSha256 = 'c'.repeat(63); }, 'wasm.layoutKernelSha256', 'invalid-value'],
    ['wasm font sha missing', (f) => { delete f.wasm.fontSha256; }, 'wasm.fontSha256', 'missing-field'],
    ['wasm missing', (f) => { delete f.wasm; }, 'wasm', 'missing-field'],
    ['bundles runtime sha bad', (f) => { f.bundles = { runtimeSha256: 'nope', compatSha256: SHA_B }; }, 'bundles.runtimeSha256', 'invalid-value'],
    ['bundles compat missing', (f) => { f.bundles = { runtimeSha256: SHA_A }; }, 'bundles.compatSha256', 'missing-field'],
  ];
  for (const [label, mutate, expectedPath, expectedCode] of cases) {
    const facts = makeEnvFacts();
    mutate(facts);
    const built = buildM2FormalEnvManifest(facts);
    assertDeepFrozen(built);
    assert.equal(built.ok, false, `${label}: 必须 ok=false`);
    assert.equal(built.manifest, null, `${label}: manifest 必须 null`);
    assert.ok(
      built.errors.some((e) => e.path === expectedPath && e.code === expectedCode),
      `${label}: 期望 ${expectedCode}@${expectedPath}，实际 ${JSON.stringify(built.errors)}`,
    );
  }
});

test('m427 env builder: requireBundles option toggles bundles requirement; invalid options fail closed', () => {
  const facts = makeEnvFacts();
  const withoutBundles = buildM2FormalEnvManifest(facts);
  assert.equal(withoutBundles.ok, true);
  assert.equal('bundles' in withoutBundles.manifest, false);
  assert.equal(withoutBundles.derived.bundlesBound, false);

  const required = buildM2FormalEnvManifest(facts, { requireBundles: true });
  assert.equal(required.ok, false);
  assert.equal(required.manifest, null);
  assert.ok(required.errors.some((e) => e.path === 'bundles' && e.code === 'missing-field'));

  const withBundles = buildM2FormalEnvManifest({ ...facts, bundles: { runtimeSha256: SHA_A, compatSha256: SHA_B } }, { requireBundles: true });
  assert.equal(withBundles.ok, true, JSON.stringify(withBundles.errors));
  assert.equal(withBundles.derived.bundlesBound, true);

  const badOptions = buildM2FormalEnvManifest(facts, { requireBundles: 'yes' });
  assert.equal(badOptions.ok, false);
  assert.ok(badOptions.errors.some((e) => e.path === 'options.requireBundles' && e.code === 'invalid-option'));
  const unknownOption = buildM2FormalEnvManifest(facts, { thresholds: {} });
  assert.equal(unknownOption.ok, false);
  assert.ok(unknownOption.errors.some((e) => e.path === 'options.thresholds' && e.code === 'unexpected-option'));
  for (const badOpt of [null, [], 'x', 42]) {
    const res = buildM2FormalEnvManifest(facts, badOpt);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.path === 'options' && e.code === 'invalid-option'));
  }
});

test('m427 env builder: rejects threshold/window-policy/self-attestation/exemption/outerMeta smuggling keys', () => {
  const selfAttestation = ['formalPass', 'accepted', 'verdict', 'gatePass', 'milestonePass', 'milestoneGo', 'formalGatePass', 'allGatesPass', 'pass', 'overallPass'];
  for (const key of selfAttestation) {
    const facts = { ...makeEnvFacts(), [key]: true };
    const res = buildM2FormalEnvManifest(facts);
    assert.equal(res.ok, false, key);
    assert.ok(res.errors.some((e) => e.path === key && e.code === 'forbidden-self-attestation-field'), `${key}: ${JSON.stringify(res.errors)}`);
  }
  const exemptions = ['capabilities', 'textMode', 'notApplicable', 'sceneKind', 'sceneType', 'pureVector', 'vectorOnly', 'hasText', 'inkApplicable', 'inkMassApplicable'];
  for (const key of exemptions) {
    const facts = { ...makeEnvFacts(), [key]: 'x' };
    const res = buildM2FormalEnvManifest(facts);
    assert.equal(res.ok, false, key);
    assert.ok(res.errors.some((e) => e.path === key && e.code === 'forbidden-exemption-field'), key);
  }
  const thresholds = ['thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy', 'maxLoadPct', 'minSampleCounts', 'windowValid', 'exclusiveWindow', 'windowValidChecks', 'windowValidFailedChecks', 'approvals', 'report', 'bundle'];
  for (const key of thresholds) {
    const facts = { ...makeEnvFacts(), [key]: {} };
    const res = buildM2FormalEnvManifest(facts);
    assert.equal(res.ok, false, key);
    assert.ok(res.errors.some((e) => e.path === key && e.code === 'threshold-override-rejected'), `${key}: ${JSON.stringify(res.errors)}`);
  }
  const claims = ['outerMeta', 'outerMetaPath', 'windowId', 'coldDeck', 'p0', 'pageErrors', 'circuitDrill', 'intervalRuling'];
  for (const key of claims) {
    const facts = { ...makeEnvFacts(), [key]: {} };
    const res = buildM2FormalEnvManifest(facts);
    assert.equal(res.ok, false, key);
    assert.ok(res.errors.some((e) => e.path === key && e.code === 'forbidden-key'), key);
  }

  const snakeTop = buildM2FormalEnvManifest({ ...makeEnvFacts(), os_platform: 'win32' });
  assert.equal(snakeTop.ok, false);
  assert.ok(snakeTop.errors.some((e) => e.path === 'os_platform' && e.code === 'snake-case-alias'));
  const snakeGpu = makeEnvFacts();
  snakeGpu.gpu = { ...snakeGpu.gpu, unmasked_renderer: 'x' };
  const snakeGpuRes = buildM2FormalEnvManifest(snakeGpu);
  assert.equal(snakeGpuRes.ok, false);
  assert.ok(snakeGpuRes.errors.some((e) => e.path === 'gpu.unmasked_renderer' && e.code === 'snake-case-alias'));
  const unknownTop = buildM2FormalEnvManifest({ ...makeEnvFacts(), surprise: 1 });
  assert.equal(unknownTop.ok, false);
  assert.ok(unknownTop.errors.some((e) => e.path === 'surprise' && e.code === 'unexpected-field'));
  const unknownSection = makeEnvFacts();
  unknownSection.os = { ...unknownSection.os, extra: 'x' };
  const unknownSectionRes = buildM2FormalEnvManifest(unknownSection);
  assert.equal(unknownSectionRes.ok, false);
  assert.ok(unknownSectionRes.errors.some((e) => e.path === 'os.extra' && e.code === 'unexpected-field'));
});

test('m427 env builder: hostile inputs and optional metadata never throw (getters/cycles/class/NaN/sparse/dangerous keys)', () => {
  for (const bad of [null, undefined, [], 42, 'text', new Date(), () => {}]) {
    const res = buildM2FormalEnvManifest(bad);
    assertDeepFrozen(res);
    assert.equal(res.ok, false);
    assert.equal(res.manifest, null);
    assert.ok(res.errors.some((e) => e.code === 'invalid-manifest'));
  }

  const getterFacts = makeEnvFacts();
  Object.defineProperty(getterFacts, 'chrome', { enumerable: true, get() { throw new Error('hostile chrome getter'); } });
  const getterRes = buildM2FormalEnvManifest(getterFacts);
  assert.equal(getterRes.ok, false);
  assert.ok(getterRes.errors.some((e) => e.path === 'chrome' && e.code === 'unreadable-field'));

  const cyclic = makeEnvFacts();
  const loop = { label: 'loop' };
  loop.self = loop;
  cyclic.notes = loop;
  const cyclicRes = buildM2FormalEnvManifest(cyclic);
  assert.equal(cyclicRes.ok, false);
  assert.ok(cyclicRes.errors.some((e) => e.code === 'cyclic-input'));

  const nanNotes = makeEnvFacts();
  nanNotes.notes = { value: Number.NaN };
  const nanRes = buildM2FormalEnvManifest(nanNotes);
  assert.equal(nanRes.ok, false);
  assert.ok(nanRes.errors.some((e) => e.code === 'invalid-number'));

  const protoPollution = makeEnvFacts();
  protoPollution.notes = JSON.parse('{"__proto__":{"polluted":true},"safe":1}');
  const protoRes = buildM2FormalEnvManifest(protoPollution);
  assert.equal(protoRes.ok, false);
  assert.ok(protoRes.errors.some((e) => e.code === 'forbidden-key'));
  assert.equal(({}).polluted, undefined, '原型不得被污染');

  const sparse = makeEnvFacts();
  // eslint-disable-next-line no-sparse-arrays
  sparse.notes = [1, , 3];
  const sparseRes = buildM2FormalEnvManifest(sparse);
  assert.equal(sparseRes.ok, false);
  assert.ok(sparseRes.errors.some((e) => e.code === 'invalid-type' && e.path === 'notes[1]'));

  const deep = makeEnvFacts();
  let cursor = {};
  deep.notes = cursor;
  for (let i = 0; i < 40; i += 1) {
    cursor.next = {};
    cursor = cursor.next;
  }
  const deepRes = buildM2FormalEnvManifest(deep);
  assert.equal(deepRes.ok, false);
  assert.ok(deepRes.errors.some((e) => e.code === 'too-deep'));

  const classGpu = makeEnvFacts();
  classGpu.gpu = new (class Gpu { constructor() { this.renderer = 'AMD D3D11'; } })();
  const classRes = buildM2FormalEnvManifest(classGpu);
  assert.equal(classRes.ok, false);
  assert.ok(classRes.errors.some((e) => e.path === 'gpu' && e.code === 'invalid-type'));

  const badMeta = makeEnvFacts();
  badMeta.userAgent = 42;
  badMeta.platform = 7;
  badMeta.notes = () => {};
  const badMetaRes = buildM2FormalEnvManifest(badMeta);
  assert.equal(badMetaRes.ok, false);
  assert.ok(badMetaRes.errors.some((e) => e.path === 'userAgent' && e.code === 'invalid-type'));
  assert.ok(badMetaRes.errors.some((e) => e.path === 'platform' && e.code === 'invalid-type'));
  assert.ok(badMetaRes.errors.some((e) => e.path === 'notes' && e.code === 'invalid-type'));

  const nullPlatform = makeEnvFacts();
  nullPlatform.platform = null;
  const nullPlatformRes = buildM2FormalEnvManifest(nullPlatform);
  assert.equal(nullPlatformRes.ok, true, JSON.stringify(nullPlatformRes.errors));
  assert.equal(nullPlatformRes.manifest.platform, null);
});

test('m427 env builder: built manifest is accepted by M364 prepareWindowDriver (M359 bundles binding) and bundles conflicts reject', async () => {
  const bindingEnv = buildCompliant().manifest;
  const builtBinding = buildAuditBundleBinding({ files: BUNDLE_FILES, roles: BUNDLE_ROLES });
  assert.equal(builtBinding.ok, true, JSON.stringify(builtBinding.errors));
  const envBundles = builtBinding.binding.envBundles;

  const drivers = createM2FormalWindowDrivers({
    prepare: { bundle: { files: BUNDLE_FILES, roles: BUNDLE_ROLES }, environment: bindingEnv },
  });
  const out = await drivers.prepareWindow({ phaseId: 'pre-lock-prep' });
  assert.equal(out.environment.os.platform, 'win32');
  assert.equal(out.environment.chrome.version, '159.0.8154.113');
  assert.equal(out.environment.gpu.unmaskedRenderer, makeEnvFacts().gpu.unmaskedRenderer);
  assert.deepEqual(out.environment.git, makeEnvFacts().git);
  assert.deepEqual(out.environment.wasm, makeEnvFacts().wasm);
  assert.equal(out.environment.fixture, SYNTHETIC_DISCLAIMER);
  assert.deepEqual(out.environment.bundles, envBundles, 'M359 binding 必须补齐 bundles');
  assert.equal(Array.isArray(out.evidenceLayers.measured), true);
  assert.equal(typeof out.disclosure, 'object');

  // Pre-bound bundles from the builder must agree with M359 (no conflict).
  const withBundles = buildM2FormalEnvManifest({ ...makeEnvFacts(), bundles: envBundles });
  assert.equal(withBundles.ok, true, JSON.stringify(withBundles.errors));
  const prepared = await createM2FormalWindowDrivers({
    prepare: { bundle: { files: BUNDLE_FILES, roles: BUNDLE_ROLES }, environment: withBundles.manifest },
  }).prepareWindow({});
  assert.deepEqual(prepared.environment.bundles, envBundles);

  // A conflicting bundles claim is rejected by M364 prepare (and the builder
  // rejects non-conforming sha256 anyway).
  const conflict = buildM2FormalEnvManifest({
    ...makeEnvFacts(),
    bundles: { runtimeSha256: 'e'.repeat(64), compatSha256: 'f'.repeat(64) },
  });
  assert.equal(conflict.ok, true);
  await assert.rejects(
    () => createM2FormalWindowDrivers({
      prepare: { bundle: { files: BUNDLE_FILES, roles: BUNDLE_ROLES }, environment: conflict.manifest },
    }).prepareWindow({}),
    (error) => error && error.code === 'prepare-environment-bundle-conflict',
  );
});
