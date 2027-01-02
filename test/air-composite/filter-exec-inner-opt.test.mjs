// M941: inner-loop allocation reduction in filter-exec.mjs must be behaviour
// neutral. Runs the committed baseline (git show audit-tower-base:...) and the
// branch module side by side against an identical recording mock GL and
// asserts deep-equal results and an identical GL call sequence (method, args,
// argument identity topology and draw uniforms) for blur / brightness /
// contrast / drop-shadow / combined filters and a multi-item plan.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createMockGL, srcDirPath, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const WORKTREE_ROOT = path.resolve(srcDirPath(), '..', '..');
const FILTER_EXEC_REL = 'src/air-composite/filter-exec.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(path.join(WORKTREE_ROOT, 'crates/audit-core/dist/audit_core.wasm')))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
});
const priorValueCoreProvider = getValueCoreAdapterProvider();
test.before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const { createElementFilterPass } = await import(srcModuleUrl('filter-exec.mjs'));

function loadBaselineModule() {
  const source = execFileSync('git', ['show', `audit-tower-base:${FILTER_EXEC_REL}`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  const moduleDir = path.dirname(path.join(WORKTREE_ROOT, FILTER_EXEC_REL));
  const rewritten = source.replace(
    /(from\s+['"])(\.\.?\/[^'"]+)(['"])/g,
    (_m, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(moduleDir, spec)).href}${post}`,
  );
  assert.notEqual(rewritten, source, 'baseline relative imports resolved to the worktree src tree');
  const dir = mkdtempSync(path.join(tmpdir(), 'm941-filter-exec-baseline-'));
  const file = path.join(dir, 'filter-exec-baseline.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return { dir, url: pathToFileURL(file).href };
}

const baseline = loadBaselineModule();
const { createElementFilterPass: createBaselineFilterPass } = await import(baseline.url);
test.after(() => {
  try { rmSync(baseline.dir, { recursive: true, force: true }); } catch { /* temp dir cleanup */ }
});

const VIEWPORT = { width: 320, height: 240, dpr: 1 };

function makeItem(filter, overrides = {}) {
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    filter,
    opacity: 0.9,
    bounds: [100, 50, 80, 40],
    rect: [100, 50, 80, 40],
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    color: [1, 1, 1, 0.9],
    ...overrides,
  };
}

function makeEnv() {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  return { env, pool };
}

// Canonical token stream for recorded calls: primitives verbatim, array-likes
// by element, objects by first-encounter identity ordinal (so the same object
// reused later in the run maps to the same token in both arms).
function makeCallCanonicalizer() {
  let ordinal = 0;
  const seen = new WeakMap();
  const tokenFor = (value) => {
    if (value === null || value === undefined || typeof value !== 'object') {
      if (typeof value === 'number' && Number.isNaN(value)) return 'NaN';
      if (typeof value === 'number' && Object.is(value, -0)) return '-0';
      if (typeof value === 'bigint') return `${value}n`;
      return value;
    }
    if (ArrayBuffer.isView(value)) return { view: value.constructor.name, values: Array.from(value) };
    if (Array.isArray(value)) return value.map(tokenFor);
    let id = seen.get(value);
    if (id === undefined) {
      ordinal += 1;
      id = `${value.__mockKind || 'object'}#${ordinal}`;
      seen.set(value, id);
    }
    return id;
  };
  return (calls) => calls.map((call) => [call.method, call.args.map(tokenFor)]);
}

function copyDraws(env, from = 0) {
  return env.state.drawHistory.slice(from).map((draw) => {
    const uniforms = {};
    for (const [key, value] of Object.entries(draw.uniforms)) {
      uniforms[key] = Array.isArray(value) ? value.slice() : value;
    }
    return {
      mode: draw.mode,
      first: draw.first,
      count: draw.count,
      viewport: draw.viewport.slice(),
      uniforms,
      blendEnabled: draw.blendEnabled,
      blendFunc: draw.blendFunc.slice(),
      blendEquation: draw.blendEquation.slice(),
      scissorTest: draw.scissorTest,
      stencilTest: draw.stencilTest,
      depthTest: draw.depthTest,
      cullFaceEnabled: draw.cullFaceEnabled,
    };
  });
}

function runArmWithResult(createPass, items, callExtra = {}) {
  const { env, pool } = makeEnv();
  const pass = createPass({ gl: env.gl, fboPool: pool });
  const result = pass.composite({ viewport: VIEWPORT, plan: { items }, levels: 2, ...callExtra });
  return {
    result,
    calls: makeCallCanonicalizer()(env.calls),
    draws: copyDraws(env),
    errors: env.errors.slice(),
    inUse: pool.getStats().inUse,
    pass,
    env,
  };
}

function normalizeForCompare(value) {
  return JSON.parse(JSON.stringify(value, (_k, v) => {
    if (typeof v === 'number' && Number.isNaN(v)) return '__NaN__';
    if (typeof v === 'number' && Object.is(v, -0)) return 0;
    if (typeof v === 'bigint') return String(v);
    return v;
  }));
}

const SCENARIOS = [
  ['blur(6px)', 'blur kawase'],
  ['blur(4px) brightness(1.3)', 'blur + brightness'],
  ['brightness(0.5)', 'brightness'],
  ['contrast(1.4)', 'contrast'],
  ['drop-shadow(5px 3px 2px rgba(0, 0, 0, 0.5))', 'drop-shadow'],
  [
    'drop-shadow(4px 2px 3px rgba(0, 0, 0, 0.4)) blur(4px) brightness(1.3) contrast(1.2)',
    'combined drop-shadow + blur + colour chain',
  ],
];

for (const [css, label] of SCENARIOS) {
  test(`M941: baseline vs branch parity for ${label} (${css})`, () => {
    const items = [makeItem(css)];
    const base = runArmWithResult(createBaselineFilterPass, items);
    const next = runArmWithResult(createElementFilterPass, items);
    assert.deepEqual(next.calls, base.calls, 'GL call sequence (method/args/identity topology) must match baseline');
    assert.deepEqual(next.draws, base.draws, 'draw history must match baseline');
    assert.deepEqual(next.errors, [], 'no mock GL errors');
    assert.deepEqual(base.errors, [], 'no baseline mock GL errors');
    assert.equal(next.inUse, 0, 'pool handles released');
    assert.deepEqual(
      normalizeForCompare(next.result),
      normalizeForCompare(base.result),
      'apply result must deep-equal baseline',
    );
    next.pass.dispose();
    base.pass.dispose();
  });
}

test('M941: multi-item mixed plan parity (shared per-call scratch must not leak across items)', () => {
  const items = [
    makeItem('drop-shadow(4px 2px 3px rgba(0, 0, 0, 0.4)) blur(4px) brightness(1.3)', { nodeId: 101, bounds: [20, 30, 60, 40], rect: [20, 30, 60, 40] }),
    makeItem('brightness(1)', { nodeId: 102, bounds: [120, 30, 50, 30], rect: [120, 30, 50, 30] }),
    makeItem('contrast(0.8) saturate(1.5)', { nodeId: 103, bounds: [40, 110, 70, 50], rect: [40, 110, 70, 50] }),
    makeItem('blur(5px)', { nodeId: 104, bounds: [160, 120, 45, 35], rect: [160, 120, 45, 35] }),
  ];
  const base = runArmWithResult(createBaselineFilterPass, items);
  const next = runArmWithResult(createElementFilterPass, items);
  assert.deepEqual(next.calls, base.calls, 'GL call sequence must match baseline');
  assert.deepEqual(next.draws, base.draws, 'draw history must match baseline');
  assert.deepEqual(next.errors, []);
  assert.equal(next.inUse, 0);
  assert.deepEqual(normalizeForCompare(next.result), normalizeForCompare(base.result), 'result deep-equal');
  next.pass.dispose();
  base.pass.dispose();
});

test('M941: same pass reuse across repeated composite calls stays parity-stable', () => {
  const items = [makeItem('drop-shadow(2px 2px 2px rgba(0, 0, 0, 0.5)) blur(3px)')];
  const mk = (createPass) => {
    const { env, pool } = makeEnv();
    const pass = createPass({ gl: env.gl, fboPool: pool });
    const first = pass.composite({ viewport: VIEWPORT, plan: { items }, levels: 2 });
    const from = env.state.drawHistory.length;
    const second = pass.composite({ viewport: VIEWPORT, plan: { items }, levels: 2 });
    const secondDraws = copyDraws(env, from);
    return { pass, env, first, second, secondDraws, calls: makeCallCanonicalizer()(env.calls), errors: env.errors.slice(), inUse: pool.getStats().inUse };
  };
  const base = mk(createBaselineFilterPass);
  const next = mk(createElementFilterPass);
  assert.deepEqual(next.calls, base.calls);
  assert.deepEqual(next.secondDraws, base.secondDraws);
  assert.deepEqual(next.errors, []);
  assert.equal(next.inUse, 0);
  assert.deepEqual(normalizeForCompare(next.first), normalizeForCompare(base.first));
  assert.deepEqual(normalizeForCompare(next.second), normalizeForCompare(base.second));
  next.pass.dispose();
  base.pass.dispose();
});
