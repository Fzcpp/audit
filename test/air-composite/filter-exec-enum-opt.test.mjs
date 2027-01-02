import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createMockGL, GL_CONSTANTS } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import * as branchModule from '../../src/air-composite/filter-exec.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const BASELINE_SHA = 'ea3f87a66bc56bc07e75fc797aeda3e863820555';
const SOURCE_REL = 'src/air-composite/filter-exec.mjs';
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FILTER_DIR = path.join(REPO_ROOT, 'src', 'air-composite');
const VIEWPORT = Object.freeze({ width: 320, height: 240, dpr: 1 });

const wasmExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({ exports: wasmExports, memory: wasmExports.memory });
const priorValueCoreProvider = getValueCoreAdapterProvider();

test.before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});

const baselineDir = path.join(REPO_ROOT, 'out', `m1071-baseline-${process.pid}-${Date.now()}`);
const baselinePath = path.join(baselineDir, 'filter-exec-baseline.mjs');
mkdirSync(baselineDir, { recursive: true });
const rawBaseline = execFileSync('git', ['show', `${BASELINE_SHA}:${SOURCE_REL}`], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});
const baselineSource = rawBaseline.replace(
  /(from\s+['"])(\.[^'"]+)(['"])/g,
  (_m, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(FILTER_DIR, spec)).href}${post}`,
);
writeFileSync(baselinePath, baselineSource, 'utf8');
const baselineModule = await import(pathToFileURL(baselinePath).href);

test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
  rmSync(baselineDir, { recursive: true, force: true });
  try { rmdirSync(path.dirname(baselineDir)); } catch { /* out/ not empty or absent */ }
});

function makeSpyGL(options = {}) {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const gl = env.gl;
  if (options.blitOnly) delete gl.copyTexSubImage2D;
  if (!('flush' in gl)) gl.flush = () => {};
  const log = [];
  for (const key of Object.keys(gl)) {
    const value = gl[key];
    if (typeof value !== 'function') continue;
    gl[key] = function (...args) {
      log.push([key, args.map((a) => snapshotArg(a))]);
      return Reflect.apply(value, this, args);
    };
  }
  return { env, gl, log };
}

function snapshotArg(value) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(snapshotArg);
  if (ArrayBuffer.isView(value)) return { view: value.constructor.name, data: Array.from(value) };
  if (value.__mockKind) return { handle: value.__mockKind, id: value.id ?? null, name: value.name ?? undefined };
  return { keys: Object.keys(value).sort() };
}

function makeItem(filter, overrides = {}) {
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 11,
    filter,
    opacity: 0.85,
    bounds: [60, 40, 70, 50],
    rect: [60, 40, 70, 50],
    radius: [10, 10, 10, 10],
    matrix: [1, 0, 0, 1, 0, 0],
    color: [0.9, 0.7, 0.5, 0.85],
    ...overrides,
  };
}

function normalize(value, seen = new WeakMap(), ids = []) {
  if (typeof value === 'function') return '[Function]';
  if (value === null || value === undefined || typeof value !== 'object') {
    if (typeof value === 'number' && Number.isNaN(value)) return '__NaN__';
    if (typeof value === 'number' && Object.is(value, -0)) return 0;
    return value;
  }
  if (seen.has(value)) return { ref: seen.get(value) };
  const id = ids.length;
  ids.push(value);
  seen.set(value, id);
  if (Array.isArray(value)) return value.map((v) => normalize(v, seen, ids));
  if (ArrayBuffer.isView(value)) return { view: value.constructor.name, data: Array.from(value, (v) => normalize(v, seen, ids)) };
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === 'gl' || key === 'error' || key === 'cause' || key === 'pass') continue;
    out[key] = normalize(value[key], seen, ids);
  }
  if (value.code !== undefined) out.code = value.code;
  if (value.message !== undefined) out.message = value.message;
  return out;
}

function snapshotDraws(env) {
  return env.state.drawHistory.map((draw) => ({
    mode: draw.mode,
    first: draw.first,
    count: draw.count,
    programId: draw.programId,
    viewport: draw.viewport.slice(),
    uniforms: normalize(draw.uniforms),
    blendEnabled: draw.blendEnabled,
    blendFunc: draw.blendFunc.slice(),
    blendEquation: draw.blendEquation.slice(),
    scissorTest: draw.scissorTest,
    stencilTest: draw.stencilTest,
    depthTest: draw.depthTest,
    cullFaceEnabled: draw.cullFaceEnabled,
  }));
}

function runScenario(createPass, scenario) {
  const spy = makeSpyGL(scenario);
  const { gl, env, log } = spy;
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createPass({ gl, fboPool: pool, ...(scenario.factory || {}) });
  const results = [];
  const drawsBefore = env.state.drawHistory.length;
  let thrown = null;

  const runStep = (fn) => {
    try {
      const res = fn();
      results.push({ ok: true, value: normalize(res), stats: normalize(pass.getStats()) });
    } catch (err) {
      thrown = err;
      results.push({
        ok: false,
        name: err && err.name,
        code: err && err.code,
        message: err && err.message,
        stats: normalize(pass.getStats()),
      });
    }
  };

  for (const step of scenario.steps) {
    if (step.kind === 'composite') {
      runStep(() => pass.composite({ viewport: VIEWPORT, plan: { items: step.items }, ...(step.opts || {}) }));
    } else if (step.kind === 'apply') {
      runStep(() => pass.apply(step.items, { viewport: VIEWPORT, ...(step.opts || {}) }));
    } else if (step.kind === 'snapshot') {
      let snap = null;
      runStep(() => {
        snap = pass.snapshot({ viewport: VIEWPORT, filterItems: step.items }, step.opts || {});
        if (!snap || !snap.present) return { present: null };
        const presented = snap.present({ viewport: VIEWPORT, filterItems: step.items }, step.presentOpts || {});
        snap.release();
        return { presented: normalize(presented), stats: normalize(pass.getStats()) };
      });
    } else if (step.kind === 'mutateEnum') {
      gl[step.key] = step.value;
    }
  }

  let disposeError = null;
  try { pass.dispose(); } catch (err) { disposeError = String(err && err.message ? err.message : err); }
  assert.deepEqual(env.errors, [], 'mock GL reported no validation errors');

  return {
    log,
    results,
    draws: env.state.drawHistory.slice(drawsBefore).map((d) => ({
      ...snapshotDraws({ state: { drawHistory: [d] } })[0],
    })),
    thrown: thrown ? { name: thrown.name, code: thrown.code, message: thrown.message } : null,
    disposeError,
    poolInUse: pool.getStats().inUse,
  };
}

const SCENARIOS = [
  {
    name: 'gaussian multi-draw blur + colour chain',
    factory: { algorithm: 'gaussian' },
    steps: [
      { kind: 'composite', items: [makeItem('blur(6px) brightness(1.25) saturate(1.4)')] },
      { kind: 'composite', items: [makeItem('blur(4px) contrast(1.2)', { nodeId: 12, bounds: [40, 30, 60, 40], rect: [40, 30, 60, 40] })] },
      { kind: 'composite', items: [makeItem('brightness(1.1)'), makeItem('blur(3px)', { nodeId: 13 })] },
    ],
  },
  {
    name: 'dual-kawase blur with drop-shadows and elliptical radii',
    factory: { levels: 2 },
    steps: [
      {
        kind: 'composite',
        items: [makeItem('drop-shadow(4px 3px 5px rgba(10, 20, 30, 0.6)) drop-shadow(-2px 4px 3px rgba(200, 50, 10, 0.4)) blur(7px) hue-rotate(15deg)', {
          radius: [18, 10, 22, 12],
          radiusY: [12, 16, 10, 14],
        })],
      },
    ],
  },
  {
    name: 'mixed identity, skipped, composite and sourceTexture pre-captured passes',
    steps: [
      {
        kind: 'composite',
        items: [
          makeItem('blur(5px)', { nodeId: 21 }),
          makeItem('opacity(1)', { nodeId: 22, opacity: 1, bounds: [10, 12, 30, 20], rect: [10, 12, 30, 20] }),
          makeItem('url(#unsupported)', { nodeId: 23 }),
        ],
        opts: { earlyRelease: true },
      },
      { kind: 'apply', items: [makeItem('blur(3px) grayscale(0.5)', { nodeId: 24 })], opts: { sourceTexture: null } },
    ],
  },
  {
    name: 'pre-draw snapshot present/release flow with blur and colour',
    steps: [
      { kind: 'snapshot', items: [makeItem('blur(4px) sepia(0.4)', { nodeId: 31 })] },
      { kind: 'snapshot', items: [makeItem('brightness(0.95)', { nodeId: 32, opacity: 1 })] },
    ],
  },
  {
    name: 'blit fallback and mutable enum reads on mock context',
    blitOnly: true,
    steps: [
      { kind: 'composite', items: [makeItem('blur(3px) invert(0.2)', { nodeId: 41 })] },
      { kind: 'mutateEnum', key: 'TEXTURE_2D', value: 0x0de1 },
      { kind: 'composite', items: [makeItem('blur(2px)', { nodeId: 42 })] },
    ],
  },
  {
    name: 'invalid plan and invalid bounds error branches preserve fail-closed results',
    steps: [
      { kind: 'apply', items: [{ role: 'filter', kind: RENDER_KIND.LAYER_QUAD, bounds: [-1] }] },
      { kind: 'composite', items: [makeItem('blur(4px)', { bounds: 'bad-bounds' })] },
      { kind: 'composite', items: [makeItem('blur(4px)', { nodeId: 43 })] },
    ],
  },
];

for (const scenario of SCENARIOS) {
  test(`M1071 GL call log and return stats parity: ${scenario.name}`, () => {
    const base = runScenario(baselineModule.createElementFilterPass, scenario);
    const next = runScenario(branchModule.createElementFilterPass, scenario);
    assert.deepEqual(next.log, base.log, 'GL method name + args sequence must match pinned baseline');
    assert.deepEqual(next.draws, base.draws, 'draw call uniforms/viewports/caps must match pinned baseline');
    assert.deepEqual(next.results, base.results, 'return values and running pass stats must match pinned baseline');
    assert.deepEqual(next.thrown, base.thrown);
    assert.equal(next.disposeError, base.disposeError);
    assert.equal(next.poolInUse, 0, 'all pooled FBO handles released');
  });
}

test('M1071 public export surface matches pinned baseline exactly', () => {
  assert.deepEqual(Object.keys(branchModule).sort(), Object.keys(baselineModule).sort());
  for (const key of Object.keys(baselineModule)) {
    if (typeof baselineModule[key] === 'function') {
      assert.equal(branchModule[key].length, baselineModule[key].length, `fn.length unchanged for ${key}`);
    } else {
      assert.deepEqual(branchModule[key], baselineModule[key], `export value unchanged for ${key}`);
    }
  }
  assert.ok(Object.isFrozen(GL_CONSTANTS));
});
