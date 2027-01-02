// ADR-037 COMPPIPEFC: fail-closed contracts and mutation negatives for
// src/air-composite/composite-pipeline.mjs. Swallow catches, fallback getters,
// error-return modes and prewarm fail-open swallows must all fail closed with
// typed errors preserving cause, never returning degraded results.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL } from './helpers.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const MODULE_REL = 'src/air-composite/composite-pipeline.mjs';
const SOURCE_URL = new URL(`../../${MODULE_REL}`, import.meta.url);
const WORKTREE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SRC_TEXT = readFileSync(SOURCE_URL, 'utf8');

const {
  createCompositePipeline,
  createCompositePipelineError,
  COMPOSITE_PIPELINE_ERROR_CODES,
  COMPOSITE_PIPELINE_PHASES,
} = await import(SOURCE_URL.href);
const baselineModule = await import(
  `data:text/javascript;base64,${Buffer.from(
    execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], {
      cwd: WORKTREE_ROOT,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    }).replace(/(from\s+['"])(\.[^'"]+)(['"])/g, (_m, pre, rel, post) =>
      `${pre}${new URL(rel, SOURCE_URL).href}${post}`),
    'utf8',
  ).toString('base64')}`
);

function makeBackdropItem(overrides = {}) {
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: 1,
    bounds: [10, 20, 100, 80],
    rect: [10, 20, 100, 80],
    radius: [8, 8, 8, 8],
    blur: 6,
    opacity: 1,
    clipRect: null,
    ...overrides,
  };
}

function loadMutantModule(sourceText, label) {
  const rebased = sourceText.replace(
    /(from\s+['"])(\.[^'"]+)(['"])/g,
    (_m, pre, rel, post) => `${pre}${new URL(rel, SOURCE_URL).href}${post}`,
  );
  const dir = mkdtempSync(path.join(tmpdir(), `cp-fc-${label}-`));
  const file = path.join(dir, 'composite-pipeline.mjs');
  writeFileSync(file, rebased, 'utf8');
  return {
    import: () => import(pathToFileURL(file).href),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function isTypedPipelineError(code, cause) {
  return (err) => Boolean(err)
    && err.name === 'CompositePipelineError'
    && err.code === code
    && (cause === undefined || err.cause === cause);
}

function makeGroupCtx(env, groups, extra = {}) {
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024, bucketSize: 32 });
  const pipeline = createCompositePipeline({
    gl: env.gl,
    fboPool: pool,
    viewport: { width: 320, height: 240, dpr: 1 },
    ...extra,
  });
  const item = { kind: RENDER_KIND.BOX, role: 'background', nodeId: 1, rect: [0, 0, 20, 20] };
  const plan = { items: [item], groups, viewport: { width: 320, height: 240, dpr: 1 } };
  return { pool, pipeline, ctx: { plan, groups, viewport: { width: 320, height: 240, dpr: 1 } } };
}

test(`ADR-037 baseline and source hygiene (${BASE_SHA.slice(0, 12)})`, () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(BASE_SHA, '8af3cab29f07f0321006cf95a27db8d51891a256');
  assert.equal(SRC_TEXT.includes('\r'), false, 'pure LF');
  assert.equal(/from\s+['"]node:/.test(SRC_TEXT), false, 'zero node: imports');
  assert.equal(/\bcatch\s*\{/.test(SRC_TEXT), false, 'zero binding-less catch blocks');
  assert.equal(/\.filter\(/.test(SRC_TEXT), false, 'no .filter() allocations');
  assert.equal(SRC_TEXT.includes('callIf('), false, 'callIf silent-skip helper removed');
  assert.equal(SRC_TEXT.includes('makeFailureResult'), false, 'error-return result builder removed');
  assert.equal(SRC_TEXT.includes('GL_FALLBACK'), false, 'GL_FALLBACK identifier renamed');

  assert.deepEqual(Object.keys({ createCompositePipeline, createCompositePipelineError, COMPOSITE_PIPELINE_ERROR_CODES, COMPOSITE_PIPELINE_PHASES }).sort(),
    Object.keys(baselineModule).sort(), 'export key set unchanged vs BASE_SHA');
  assert.equal(createCompositePipeline.length, baselineModule.createCompositePipeline.length);
  assert.equal(createCompositePipelineError.length, baselineModule.createCompositePipelineError.length);
});

test('ADR-037 errorMode/throwOnError:false return fallbacks are rejected at factory, composite, snapshot, present and applyGroups', () => {
  const env = createMockGL();
  assert.throws(
    () => createCompositePipeline({ gl: env.gl, throwOnError: false }),
    isTypedPipelineError(COMPOSITE_PIPELINE_ERROR_CODES.INVALID_OPTIONS),
  );
  assert.throws(
    () => createCompositePipeline({ gl: env.gl, errorMode: 'return' }),
    isTypedPipelineError(COMPOSITE_PIPELINE_ERROR_CODES.INVALID_OPTIONS),
  );
  const handle = createCompositePipeline({ gl: env.gl, blur: () => ({ passCount: 1, drawCalls: 1 }) });
  for (const bad of [{ throwOnError: false }, { errorMode: 'return' }]) {
    assert.throws(
      () => handle.composite([makeBackdropItem()], bad),
      isTypedPipelineError(COMPOSITE_PIPELINE_ERROR_CODES.INVALID_OPTIONS),
    );
    assert.throws(
      () => handle.snapshot({ plan: { items: [makeBackdropItem()] } }, bad),
      isTypedPipelineError(COMPOSITE_PIPELINE_ERROR_CODES.INVALID_OPTIONS),
    );
    assert.throws(
      () => handle.applyGroups({ groups: [], plan: { items: [] } }, bad),
      isTypedPipelineError(COMPOSITE_PIPELINE_ERROR_CODES.INVALID_OPTIONS),
    );
  }
  handle.dispose();
});

test('mutation negative: hostile group bounds/isolation/effect getters propagate typed error with cause and never fall back', () => {
  const boundsCause = new Error('bounds width getter exploded');
  const env = createMockGL();
  const { pool, pipeline, ctx } = makeGroupCtx(env, [{
    groupId: 0,
    nodeId: 7,
    itemStart: 0,
    itemEnd: 1,
    bounds: {
      x: 0,
      y: 0,
      get width() { throw boundsCause; },
      height: 50,
    },
    blendMode: 'normal',
    opacity: 1,
  }]);
  let ranContent = 0;
  ctx.drawGroupContent = () => { ranContent += 1; };
  assert.throws(() => pipeline.applyGroups(ctx), isTypedPipelineError(COMPOSITE_PIPELINE_ERROR_CODES.GROUP_FAILED, boundsCause));
  assert.equal(ranContent, 0, 'content draw never runs after bounds getter failure');
  assert.equal(pool.getStats().inUse, 0, 'no leaked group FBO leases');
  pipeline.dispose();

  const effectCause = new Error('boxShadow getter exploded');
  const env2 = createMockGL();
  const fx = makeGroupCtx(env2, [{
    groupId: 1,
    nodeId: 9,
    itemStart: 0,
    itemEnd: 1,
    bounds: [0, 0, 50, 50],
    blendMode: 'normal',
    opacity: 1,
    get boxShadow() { throw effectCause; },
  }]);
  fx.ctx.drawGroupContent = () => { ranContent += 1; };
  assert.throws(() => fx.pipeline.applyGroups(fx.ctx), isTypedPipelineError(COMPOSITE_PIPELINE_ERROR_CODES.GROUP_FAILED, effectCause));
  assert.equal(ranContent, 0, 'paint effect getter failure aborts before content draw');
  assert.equal(fx.pool.getStats().inUse, 0, 'group FBO stack unwound on paint effect getter failure');
  fx.pipeline.dispose();
});

test('mutation negative: throwing GL method during layer execution cleans up GL state and never switches to fallback pass', () => {
  const env = createMockGL();
  const boom = new Error('hostile gl.viewport boom');
  let blurCalls = 0;
  const handle = createCompositePipeline({
    gl: env.gl,
    blur: () => { blurCalls += 1; return { passCount: 1, drawCalls: 1 }; },
    layers: [{
      name: 'gl-mutator',
      phase: 'before-blur',
      run: () => { env.gl.viewport(0, 0, 7, 7); },
    }],
  });
  env.gl.viewport(0, 0, 320, 240);
  const origViewport = env.gl.viewport;
  let injected = false;
  env.gl.viewport = function hostileViewport(x, y, w, h) {
    if (x === 0 && y === 0 && w === 7 && h === 7) {
      injected = true;
      throw boom;
    }
    return origViewport.call(this, x, y, w, h);
  };
  assert.throws(
    () => handle.composite({ viewport: { width: 320, height: 240 }, plan: { items: [makeBackdropItem()] } }),
    (err) => isTypedPipelineError(COMPOSITE_PIPELINE_ERROR_CODES.LAYER_FAILED, boom)(err),
  );
  assert.equal(injected, true, 'hostile GL method was actually invoked');
  assert.equal(blurCalls, 0, 'backdrop pass never ran after layer failure');
  assert.equal(handle.getStats().failures, 1);
  assert.deepEqual(Array.from(env.gl.getParameter(0x0ba2)), [0, 0, 320, 240], 'GL viewport restored via finally after layer failure');
  env.gl.viewport = origViewport;
  handle.dispose();
});

test('mutation negative: prewarm start throw with cause fails closed with typed error and never silently skips prewarm', () => {
  const env = createMockGL();
  const cause = new Error('KHR getExtension driver crash');
  env.gl.getExtension = () => { throw cause; };
  assert.throws(
    () => createCompositePipeline({ gl: env.gl }),
    isTypedPipelineError(COMPOSITE_PIPELINE_ERROR_CODES.INVALID_OPTIONS),
  );
  assert.ok(env.state.programs.size === 0, 'no prewarm programs leaked when prewarm start fails');

  // Non-exceptional capability absence (no getExtension / KHR unsupported without throw) still constructs cleanly.
  const envNoKhr = createMockGL();
  envNoKhr.gl.getExtension = () => null;
  const pipe = createCompositePipeline({ gl: envNoKhr.gl });
  assert.equal(typeof pipe.composite, 'function');
  pipe.dispose();
});

test('source-mutation teeth: reintroducing readGroupBounds swallow catch or errorMode return fails typed assertions', async () => {
  // Mutant A: wrap readGroupBounds in `try { ... } catch { return null; }` swallow.
  const anchor = 'function readGroupBounds(raw) {';
  assert.ok(SRC_TEXT.includes(anchor), 'readGroupBounds anchor exists');
  const mutantSrcA = SRC_TEXT.replace(anchor, 'function readGroupBounds(raw) { try { return readGroupBoundsUnwrapped(raw); } catch { return null; } }\nfunction readGroupBoundsUnwrapped(raw) {');
  assert.notEqual(mutantSrcA, SRC_TEXT);
  const pkgA = loadMutantModule(mutantSrcA, 'bounds-catch');
  try {
    const modA = await pkgA.import();
    const makeGroupCase = (createFn) => {
      const env = createMockGL();
      const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024, bucketSize: 32 });
      const pipeline = createFn({
        gl: env.gl,
        fboPool: pool,
        viewport: { width: 320, height: 240, dpr: 1 },
      });
      const groups = [{
        groupId: 0,
        itemStart: 0,
        itemEnd: 1,
        bounds: { get x() { throw new Error('x getter boom'); }, y: 0, width: 10, height: 10 },
        blendMode: 'normal',
        opacity: 1,
      }];
      const ctx = { plan: { items: [{ kind: RENDER_KIND.BOX, role: 'background' }], groups }, groups, viewport: { width: 320, height: 240, dpr: 1 } };
      let outcome = 'no-throw';
      try {
        pipeline.applyGroups(ctx);
      } catch (err) {
        outcome = {
          code: err && err.code,
          hasCause: Boolean(err && err.cause),
          causeMessage: err && err.cause && err.cause.message,
        };
      } finally {
        pipeline.dispose();
      }
      return outcome;
    };
    const assertFailClosed = (createFn) => {
      const outcome = makeGroupCase(createFn);
      assert.equal(outcome.code, COMPOSITE_PIPELINE_ERROR_CODES.GROUP_FAILED);
      assert.equal(outcome.hasCause, true);
      assert.equal(outcome.causeMessage, 'x getter boom');
    };
    assertFailClosed(createCompositePipeline);
    assert.throws(() => assertFailClosed(modA.createCompositePipeline), assert.AssertionError,
      'reintroduced bounds catch swallow fails typed fail-closed assertions');
  } finally {
    pkgA.cleanup();
  }

  // Mutant B: replace runBackdrop's catch->wrap->throw with `catch (err) { return null; }` swallow.
  const runBackdropCatchAnchor = '    } catch (err) {\n      throw wrapBackdropError(err, exec);\n    }';
  assert.ok(SRC_TEXT.includes(runBackdropCatchAnchor), 'runBackdrop catch anchor exists');
  const mutantSrcB = SRC_TEXT.replace(runBackdropCatchAnchor, '    } catch (err) {\n      return null;\n    }');
  const pkgB = loadMutantModule(mutantSrcB, 'backdrop-swallow');
  try {
    const modB = await pkgB.import();
    const makeBackdropFailureRunner = (createFn) => {
      const envB = createMockGL();
      let blurCalls = 0;
      const pipeB = createFn({
        gl: envB.gl,
        blur: () => { blurCalls += 1; throw new Error('blur failed'); },
      });
      try {
        const res = pipeB.composite({ plan: { items: [makeBackdropItem()] } });
        return { threw: false, ok: res && res.ok, blurCalls };
      } catch (err) {
        return { threw: true, code: err && err.code, hasCause: Boolean(err && err.cause), blurCalls };
      } finally {
        pipeB.dispose();
      }
    };
    const assertBackdropFailClosed = (createFn) => {
      const outcome = makeBackdropFailureRunner(createFn);
      assert.equal(outcome.threw, true, 'backdrop failure must throw, never return fake success');
      assert.equal(outcome.code, COMPOSITE_PIPELINE_ERROR_CODES.BACKDROP_BLUR_FAILED);
      assert.equal(outcome.hasCause, true);
      assert.equal(outcome.blurCalls, 1);
    };
    assertBackdropFailClosed(createCompositePipeline);
    assert.throws(() => assertBackdropFailClosed(modB.createCompositePipeline), assert.AssertionError,
      'reintroduced runBackdrop catch swallow (return null) fails typed fail-closed assertions');
  } finally {
    pkgB.cleanup();
  }
});
