import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(TEST_DIR, '../../src/air-runtime');

function readSource(file) {
  return readFileSync(path.join(SRC_DIR, file), 'utf8');
}

function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

test('air-runtime source has the expected module files and keeps LF line endings', () => {
  const files = readdirSync(SRC_DIR).filter((f) => f.endsWith('.mjs')).sort();
  assert.deepEqual(files, ['anim-kernel-adapter.mjs', 'diagnostics.mjs', 'host-animation-sampler.mjs', 'index.mjs', 'render-anomaly-probe.mjs', 'render-plan-anim-records.mjs', 'render-plan-base.mjs', 'render-plan-core.mjs', 'render-plan-pack.mjs', 'render-plan-pseudo.mjs', 'render-plan-style.mjs', 'render-plan-view.mjs', 'runtime.mjs', 'scheduler.mjs', 'style-record-v2-normalize.mjs']);
  for (const file of files) {
    const raw = readSource(file);
    assert.equal(raw.includes('\r'), false, `${file} must use LF line endings`);
    assert.ok(raw.length > 0, `${file} must not be empty`);
  }
});

test('air-runtime source is portable: zero node: imports, zero eval/new Function, zero DOM globals, zero drive letters', () => {
  const files = readdirSync(SRC_DIR).filter((f) => f.endsWith('.mjs'));
  const domTokens = [
    'document', 'window', 'HTMLElement', 'getComputedStyle', 'elementFromPoint',
    'MutationObserver', 'customElements', 'navigator', 'performance', 'requestAnimationFrame',
  ];
  for (const file of files) {
    const raw = readSource(file);
    const executable = stripComments(raw);
    for (const code of [raw, executable]) {
      assert.doesNotMatch(code, /\bfrom\s*['"]node:/, `${file} must not import node:*`);
      assert.doesNotMatch(code, /import\s*\(\s*['"]node:/, `${file} must not dynamic import node:*`);
      assert.doesNotMatch(code, /\brequire\s*\(/, `${file} must not call require`);
      assert.doesNotMatch(code, /\beval\s*\(/, `${file} must not use eval`);
      assert.doesNotMatch(code, /\bnew\s+Function\s*\(/, `${file} must not use new Function`);
      assert.doesNotMatch(code, /\b[A-Za-z]:[\\/]/, `${file} must not hardcode drive-letter paths`);
      for (const token of domTokens) {
        assert.doesNotMatch(code, new RegExp(`\\b${token}\\b`), `${file} must not reference ${token}`);
      }
    }
  }
});

test('air-runtime source reuses air-contracts constants/helpers instead of redefining layout offsets', () => {
  // M482: the JS planner body lives in the test oracle; the production
  // kernel partition (render-plan-core.mjs) is the surviving plan builder.
  const renderPlanCore = readSource('render-plan-core.mjs');
  const renderPlanPack = readSource('render-plan-pack.mjs');
  const runtime = readSource('runtime.mjs');
  const diagnostics = readSource('diagnostics.mjs');
  const scheduler = readSource('scheduler.mjs');
  const index = readSource('index.mjs');

  assert.match(renderPlanCore, /from '\.\.\/air-contracts\/style-contract\.mjs'/);
  assert.match(renderPlanCore, /from '\.\.\/air-contracts\/abi\.mjs'/);
  assert.doesNotMatch(renderPlanCore, /of\s+40\b|\[40\]|:\s*40\s*;/, 'must not hardcode the 40-float stride literal');
  assert.doesNotMatch(renderPlanCore, /offsetFloats\s*:\s*\d+/, 'must not redefine instance attribute offsets');

  assert.match(renderPlanPack, /from '\.\.\/air-contracts\/instance-layout\.mjs'/);
  assert.match(renderPlanPack, /\bwriteInstance\b/);
  assert.match(renderPlanPack, /\bINSTANCE_STRIDE_FLOATS\b/);
  assert.doesNotMatch(renderPlanPack, /of\s+40\b|\[40\]|:\s*40\s*;/, 'must not hardcode the 40-float stride literal');
  assert.doesNotMatch(renderPlanPack, /offsetFloats\s*:\s*\d+/, 'must not redefine instance attribute offsets');

  assert.match(runtime, /from '\.\.\/air-contracts\/instance-layout\.mjs'/);
  assert.match(runtime, /\bRENDER_KIND\.GLYPH\b/);
  assert.match(diagnostics, /from '\.\.\/air-contracts\/diagnostics-contract\.mjs'/);
  assert.match(diagnostics, /\bAUDIT_ENGINE_TAG\b/);
  assert.match(diagnostics, /\bRENDERED_RUN_KINDS\b/);
  assert.match(diagnostics, /\bTIMING_REQUIRED_FIELDS\b/);
  assert.doesNotMatch(stripComments(diagnostics), /air-native/, 'engine tag must come from the contract constant');
  assert.match(scheduler, /export function createFrameScheduler/);
  assert.doesNotMatch(index, /export \* from '\.\/render-plan\.mjs'/, 'M482: render-plan.mjs is retired from src');
  assert.match(index, /export \* from '\.\/render-plan-base\.mjs'/);
  assert.match(index, /export \* from '\.\/render-plan-style\.mjs'/);
  assert.match(index, /export \* from '\.\/render-plan-pack\.mjs'/);
  assert.match(index, /export \* from '\.\/render-plan-pseudo\.mjs'/);
  assert.match(index, /export \* from '\.\/render-plan-view\.mjs'/);
  assert.match(index, /export \* from '\.\/render-plan-anim-records\.mjs'/);
  assert.doesNotMatch(index, /render-plan-kernel\.mjs/);
  assert.match(index, /export \* from '\.\/render-plan-core\.mjs'/);
  assert.match(index, /export \* from '\.\/diagnostics\.mjs'/);
  assert.match(index, /export \* from '\.\/scheduler\.mjs'/);
  assert.match(index, /export \* from '\.\/runtime\.mjs'/);
});

test('runtime.mjs render-plan kernel-mode graph: core adapter import contract (no legacy kernel module / bridge)', () => {
  const runtime = stripComments(readSource('runtime.mjs'));
  const core = stripComments(readSource('render-plan-core.mjs'));
  assert.doesNotMatch(
    runtime,
    /render-plan-kernel\.mjs/,
    'runtime.mjs must not reference the deleted legacy render-plan kernel module',
  );
  assert.doesNotMatch(
    runtime,
    /air-kernel-bridge/,
    'runtime.mjs must not import the air-kernel-bridge modules',
  );
  assert.doesNotMatch(
    runtime,
    /render-plan-bridge/,
    'runtime.mjs must not reference the deleted render-plan bridge module',
  );
  assert.match(runtime, /from '\.\/render-plan-core\.mjs'/);
  assert.match(runtime, /\bcreateRenderPlanCoreAdapter\b/);
  assert.match(runtime, /\bisRenderPlanCoreAdapter\b/);
  assert.match(runtime, /export class RuntimeRenderPlanKernelError/);
  assert.match(runtime, /export const RUNTIME_KERNEL_ERROR_CODES/);
  assert.match(runtime, /export function setRenderPlanKernel|setRenderPlanKernel,/);
  assert.doesNotMatch(runtime, /renderPlanKernelResolver/);
  assert.doesNotMatch(runtime, /invokeRenderPlanKernel/);
  // M259 production staging adapter: pure ESM, no bridge import, routes through core helpers.
  assert.doesNotMatch(core, /air-kernel-bridge/);
  assert.doesNotMatch(core, /render-plan-bridge/);
  assert.doesNotMatch(core, /\bfrom\s*['"]\.\/render-plan-kernel\.mjs['"]/);
  assert.match(core, /from '\.\.\/air-kernel-core\/capability-router\.mjs'/);
  assert.match(core, /from '\.\.\/air-kernel-core\/core-loader\.mjs'/);
  assert.match(core, /from '\.\.\/air-kernel-core\/handoff-segments\.mjs'/);
  assert.match(core, /from '\.\/anim-kernel-adapter\.mjs'/);
  assert.match(core, /\bpackUst1SideTables\b/);
  assert.match(core, /\bSIDE_TABLE_HOST_OWNED_WORDS\b/);
});

test('render-plan production sampling routes through the anim kernel adapter; JS sampler stays test-oracle only', () => {
  // M596: the retired JS planner copy is deleted; production planning lives in
  // render-plan-core.mjs and the sampler module is render-plan-anim-records.mjs.
  const renderPlanCoreSrc = readSource('render-plan-core.mjs');
  const runtime = readSource('runtime.mjs');
  const index = readSource('index.mjs');
  const animRecords = readSource('render-plan-anim-records.mjs');
  const adapter = readSource('anim-kernel-adapter.mjs');
  assert.match(renderPlanCoreSrc, /from '\.\/anim-kernel-adapter\.mjs'/);
  assert.match(runtime, /from '\.\/render-plan-core\.mjs'/);
  assert.match(runtime, /\bcreateRenderPlanCoreAdapter\b/);
  assert.match(animRecords, /from '\.\/anim-kernel-adapter\.mjs'/);
  assert.match(animRecords, /\bcreateAnimTransitionRegistry\b/);
  assert.match(animRecords, /\bsetAnimKernelAdapter\b/);
  // The pure-JS sampler is defined/exported in the anim-records leaf; production
  // render-plan-core.mjs and runtime.mjs must not call it directly.
  const jsCalls = animRecords.match(/\bsampleAnimatedStyle\s*\(/g) || [];
  assert.equal(jsCalls.length, 1, 'only the JS oracle definition remains (no production call sites)');
  assert.doesNotMatch(renderPlanCoreSrc, /\bsampleAnimatedStyle\s*\(/);
  assert.doesNotMatch(runtime, /\bsampleAnimatedStyle\s*\(/);
  assert.match(animRecords, /export function createTransitionRegistryOracle\b/);
  assert.match(animRecords, /export function createTransitionRegistry\b/);
  assert.match(index, /export \* from '\.\/render-plan-anim-records\.mjs'/);
  assert.match(adapter, /from '\.\.\/air-kernel-core\/capability-router\.mjs'/);
  assert.match(adapter, /from '\.\.\/air-kernel-core\/core-loader\.mjs'/);
  assert.match(adapter, /ANIM_KERNEL_CAPABILITY/);
  assert.match(adapter, /CAPABILITY_MISSING/);
  assert.match(adapter, /\bcanUseCore\b/);
  assert.doesNotMatch(adapter, /from '\.\.\/air-runtime\/render-plan\.mjs'/, 'adapter must not import render-plan (cycle)');
  assert.doesNotMatch(animRecords, /from '\.\/render-plan\.mjs'/, 'anim-records leaf must not import render-plan (cycle)');
  assert.equal(readdirSync(SRC_DIR).includes('render-plan.mjs'), false, 'M482: src/air-runtime/render-plan.mjs must not exist');
});

test('air-runtime test files are pure Node with no third-party imports', () => {
  const files = readdirSync(TEST_DIR).filter((f) => f.endsWith('.test.mjs'));
  assert.ok(files.length >= 4, `expected 4+ test files, saw ${files.length}`);
  for (const file of files) {
    const raw = readFileSync(path.join(TEST_DIR, file), 'utf8');
    assert.equal(raw.includes('\r'), false, `${file} must use LF line endings`);
    const imports = [...raw.matchAll(/^import[\s\S]*?from\s+'([^']+)'/gm)].map((m) => m[1]);
    for (const spec of imports) {
      const ok = spec.startsWith('node:')
        || spec.startsWith('../../src/air-contracts/')
        || spec.startsWith('../../src/air-kernel-core/')
        || spec.startsWith('../../src/air-runtime/')
        || spec.startsWith('../../src/air-style/')
        || spec.startsWith('../../src/air-render/')
        || spec.startsWith('../../src/air-layout/')
        || spec.startsWith('../../src/air-assembly/')
        || spec.startsWith('./oracle/')
        || spec.startsWith('../air-contracts/oracle/')
        || spec === '../air-style/helpers/kernel-test-harness.mjs'
        || spec.startsWith('../../tools/wx-ir-audit/');
      assert.ok(ok, `${file} imports disallowed module ${spec}`);
    }
  }
});
