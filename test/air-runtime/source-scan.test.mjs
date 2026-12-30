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
  assert.deepEqual(files, ['anim-kernel-adapter.mjs', 'diagnostics.mjs', 'host-animation-sampler.mjs', 'index.mjs', 'render-anomaly-probe.mjs', 'render-plan-core.mjs', 'render-plan-kernel.mjs', 'render-plan.mjs', 'runtime.mjs', 'scheduler.mjs', 'style-record-v2-normalize.mjs']);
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
  const renderPlan = readSource('render-plan.mjs');
  const runtime = readSource('runtime.mjs');
  const diagnostics = readSource('diagnostics.mjs');
  const scheduler = readSource('scheduler.mjs');
  const index = readSource('index.mjs');

  assert.match(renderPlan, /from '\.\.\/air-contracts\/instance-layout\.mjs'/);
  assert.match(renderPlan, /from '\.\.\/air-contracts\/style-contract\.mjs'/);
  assert.match(renderPlan, /from '\.\.\/air-contracts\/abi\.mjs'/);
  assert.match(renderPlan, /\bwriteInstance\b/);
  assert.match(renderPlan, /\bINSTANCE_STRIDE_FLOATS\b/);
  assert.doesNotMatch(renderPlan, /of\s+40\b|\[40\]|:\s*40\s*;/, 'must not hardcode the 40-float stride literal');
  assert.doesNotMatch(renderPlan, /offsetFloats\s*:\s*\d+/, 'must not redefine instance attribute offsets');

  assert.match(runtime, /from '\.\.\/air-contracts\/instance-layout\.mjs'/);
  assert.match(runtime, /\bRENDER_KIND\.GLYPH\b/);
  assert.match(diagnostics, /from '\.\.\/air-contracts\/diagnostics-contract\.mjs'/);
  assert.match(diagnostics, /\bAUDIT_ENGINE_TAG\b/);
  assert.match(diagnostics, /\bRENDERED_RUN_KINDS\b/);
  assert.match(diagnostics, /\bTIMING_REQUIRED_FIELDS\b/);
  assert.doesNotMatch(stripComments(diagnostics), /air-native/, 'engine tag must come from the contract constant');
  assert.match(scheduler, /export function createFrameScheduler/);
  assert.match(index, /export \* from '\.\/render-plan\.mjs'/);
  assert.match(index, /export \* from '\.\/render-plan-kernel\.mjs'/);
  assert.match(index, /export \* from '\.\/render-plan-core\.mjs'/);
  assert.match(index, /export \* from '\.\/diagnostics\.mjs'/);
  assert.match(index, /export \* from '\.\/scheduler\.mjs'/);
  assert.match(index, /export \* from '\.\/runtime\.mjs'/);
});

test('runtime.mjs render-plan kernel-mode graph: core adapter import contract (no bridge / legacy kernel module)', () => {
  const runtime = stripComments(readSource('runtime.mjs'));
  const kernel = readSource('render-plan-kernel.mjs');
  const core = stripComments(readSource('render-plan-core.mjs'));
  assert.doesNotMatch(
    runtime,
    /\bfrom\s*['"]\.\/render-plan-kernel\.mjs['"]/,
    'runtime.mjs must not statically import render-plan-kernel.mjs (pulls the legacy bridge into the wx shared engine bundle)',
  );
  assert.doesNotMatch(
    runtime,
    /\bfrom\s*['"][^'"]*air-kernel-bridge[^'"]*['"]/,
    'runtime.mjs must not import the air-kernel-bridge modules',
  );
  assert.doesNotMatch(
    runtime,
    /\bfrom\s*['"][^'"]*render-plan-bridge[^'"]*['"]/,
    'runtime.mjs must not import the render-plan bridge module',
  );
  assert.match(runtime, /from '\.\/render-plan-core\.mjs'/);
  assert.match(runtime, /\bcreateRenderPlanCoreAdapter\b/);
  assert.match(runtime, /\bisRenderPlanCoreAdapter\b/);
  assert.match(runtime, /export class RuntimeRenderPlanKernelError/);
  assert.match(runtime, /export function setRenderPlanKernel|setRenderPlanKernel,/);
  assert.match(runtime, /renderPlanKernelResolver/);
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
  // Legacy kernel module still routes through the bridge and accepts the new adapter handle.
  assert.match(kernel, /from '\.\.\/air-kernel-bridge\/render-plan-bridge\.mjs'/);
  assert.match(kernel, /export function resolveRuntimeRenderPlanKernel/);
  assert.match(kernel, /isRenderPlanCoreAdapter/);
});

test('render-plan production sampling routes through the anim kernel adapter; JS sampler stays test-oracle only', () => {
  const renderPlan = readSource('render-plan.mjs');
  const adapter = readSource('anim-kernel-adapter.mjs');
  assert.match(renderPlan, /from '\.\/anim-kernel-adapter\.mjs'/);
  assert.match(renderPlan, /\bsampleAnimatedStyleViaCore\b/);
  assert.match(renderPlan, /\bcreateAnimTransitionRegistry\b/);
  assert.match(renderPlan, /\bsetAnimKernelAdapter\b/);
  // The pure-JS sampler is defined/exported for the test oracle only: no
  // production call site (`sampleAnimatedStyle(`) remains in render-plan.mjs.
  const jsCalls = renderPlan.match(/\bsampleAnimatedStyle\s*\(/g) || [];
  assert.equal(jsCalls.length, 1, 'only the JS oracle definition remains (no production call sites)');
  assert.match(renderPlan, /export function createTransitionRegistryOracle\b/);
  assert.match(renderPlan, /export function createTransitionRegistry\b/);
  assert.match(adapter, /from '\.\.\/air-kernel-core\/capability-router\.mjs'/);
  assert.match(adapter, /from '\.\.\/air-kernel-core\/core-loader\.mjs'/);
  assert.match(adapter, /ANIM_KERNEL_CAPABILITY/);
  assert.match(adapter, /CAPABILITY_MISSING/);
  assert.match(adapter, /\bcanUseCore\b/);
  assert.doesNotMatch(adapter, /from '\.\.\/air-runtime\/render-plan\.mjs'/, 'adapter must not import render-plan (cycle)');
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
        || spec.startsWith('../../src/air-assembly/');
      assert.ok(ok, `${file} imports disallowed module ${spec}`);
    }
  }
});
