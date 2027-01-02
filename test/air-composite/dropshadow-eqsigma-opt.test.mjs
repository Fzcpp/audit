// M1102: 1-level equivalentSigma fast path for unpinned small-radius drop-shadow
// blur chains (blurPxShadow in [1.5, 4]) in filter-exec.mjs.
// Differential oracle: committed BASE_SHA filter-exec.mjs loaded from git bytes
// and pinned by sha256. Covers chain draw 5 -> 3 / element draw 7 -> 5, texture
// provenance and uniform semantics, explicit levels pins (callOpts / factory
// options.levels / blurConfig.levels / item.levels / composite ctx), out-of-band
// radii, non-drop-shadow blur(), planner variance equivalence (<1e-9), plan
// cache-key separation (levels=1 eq vs levels=1 non-eq), and mutation controls.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createMockGL, GL_CONSTANTS } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { buildDualKawasePasses, createCompositePrograms } from '../../src/air-composite/blur.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import * as branchModule from '../../src/air-composite/filter-exec.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const BASE_SHA = '2e08b2806bfda4a8d5b83ac2f2ccd1a0614f8fce';
const BASELINE_SOURCE_SHA256 = 'd77c0dbe08e489fe2c1b2c252b98e15788bdc49978dd96394be7cecd48bf7455';
const SOURCE_REL = 'src/air-composite/filter-exec.mjs';
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FILTER_DIR = path.join(REPO_ROOT, 'src', 'air-composite');
const VIEWPORT = Object.freeze({ width: 320, height: 240, dpr: 1 });
const ITEM_BOX = Object.freeze([100, 50, 80, 40]);

const wasmExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')))),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({ exports: wasmExports, memory: wasmExports.memory });
const priorValueCoreProvider = getValueCoreAdapterProvider();

test.before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const rawBaseline = execFileSync('git', ['show', `${BASE_SHA}:${SOURCE_REL}`], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});
const baselineDir = path.join(REPO_ROOT, 'out', `m1102-baseline-${process.pid}-${Date.now()}`);
const baselinePath = path.join(baselineDir, 'filter-exec-baseline.mjs');
mkdirSync(baselineDir, { recursive: true });
const baselineSource = rawBaseline.replace(
  /(from\s+['"])(\.[^'"]+)(['"])/g,
  (_m, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(FILTER_DIR, spec)).href}${post}`,
);
writeFileSync(baselinePath, baselineSource, 'utf8');
const baselineModule = await import(pathToFileURL(baselinePath).href);

test.after(() => {
  rmSync(baselineDir, { recursive: true, force: true });
});

function makeItem(filter, overrides = {}) {
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    filter,
    opacity: 0.9,
    bounds: ITEM_BOX.slice(),
    rect: ITEM_BOX.slice(),
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    color: [1, 1, 1, 0.9],
    ...overrides,
  };
}

function copyArray(value) {
  return Array.isArray(value) || ArrayBuffer.isView(value) ? Array.from(value) : value;
}

function runPass(createPass, options = {}) {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048 });
  const pass = createPass({ gl: env.gl, fboPool: pool, ...(options.factory || {}) });
  const programs = createCompositePrograms(env.gl);
  const items = Array.isArray(options.items)
    ? options.items
    : [makeItem(options.filter || 'drop-shadow(2px 3px 3px rgba(0, 0, 0, 0.4))', options.itemOverrides || {})];
  const callOpts = { ...(options.callOpts || {}) };
  let res;
  const mode = options.mode || 'composite';
  if (mode === 'apply') {
    res = pass.apply(items, { viewport: VIEWPORT, ...callOpts });
  } else if (mode === 'composite-ctx') {
    const ctxOpts = options.ctxOpts || {};
    res = pass.composite({ viewport: VIEWPORT, plan: { items }, ...ctxOpts }, callOpts);
  } else {
    res = pass.composite({ viewport: VIEWPORT, plan: { items }, ...callOpts });
  }

  const snapshotTex = env.state.copyHistory.length > 0 ? env.state.copyHistory[0].texture : null;
  const texTokens = new WeakMap();
  let nextTexOrdinal = 0;
  const tokenForTex = (tex) => {
    if (!tex) return 'none';
    if (tex === snapshotTex) return 'snap';
    let tok = texTokens.get(tex);
    if (tok === undefined) {
      nextTexOrdinal += 1;
      tok = `tex${nextTexOrdinal}`;
      texTokens.set(tex, tok);
    }
    return tok;
  };
  const fbTokens = new WeakMap();
  let nextFbOrdinal = 0;
  const tokenForFb = (fb) => {
    if (!fb) return 'target';
    let tok = fbTokens.get(fb);
    if (tok === undefined) {
      nextFbOrdinal += 1;
      tok = `fb${nextFbOrdinal}`;
      fbTokens.set(fb, tok);
    }
    return tok;
  };

  const roleOf = (d) => {
    if (d.program === programs.copy) return 'copy';
    if (d.program === programs.down) return 'down';
    if (d.program === programs.up) return 'up';
    if (d.program === programs.shadow) return 'shadow';
    if (d.program === programs.composite) return 'composite';
    if (d.program === programs.gaussianH) return 'gaussianH';
    if (d.program === programs.gaussianV) return 'gaussianV';
    if (d.uniforms.u_weights !== undefined) return 'gaussian';
    if (d.uniforms.u_filterAlpha !== undefined && d.uniforms.u_shadowColor === undefined) return 'group';
    return 'other';
  };

  const draws = env.state.drawHistory.map((d) => {
    const u = d.uniforms;
    const row = {
      role: roleOf(d),
      dst: tokenForFb(d.framebuffer),
      src: tokenForTex(d.textures.u_texture),
      viewport: d.viewport.slice(),
    };
    if (d.framebuffer) {
      const attachedTex = d.framebuffer.attachments.get(GL_CONSTANTS.COLOR_ATTACHMENT0);
      row.dstTex = tokenForTex(attachedTex);
      assert.equal(row.dstTex, tokenForTex(attachedTex), 'fb color attachment texture identity');
    } else {
      row.dstTex = 'target';
    }
    for (const key of [
      'u_offset', 'u_texelSize', 'u_uvRect', 'u_uvClamp', 'u_shadowColor', 'u_shadowAlpha',
      'u_opacity', 'u_filterAlpha', 'u_filterStepCount', 'u_matrix', 'u_quadSizePx',
      'u_radius', 'u_layerSizePx', 'u_contentOffsetPx', 'u_viewport', 'u_step', 'u_radius',
    ]) {
      if (u[key] !== undefined) row[key] = copyArray(u[key]);
    }
    return row;
  });

  const summary = {
    ok: res.ok,
    passCount: res.passCount,
    drawCalls: res.drawCalls,
    itemPassCounts: res.items.map((it) => it.passCount),
    itemShadowsApplied: res.items.map((it) => it.shadowsApplied),
    regions: res.items.map((it) => (it.result ? it.result.region.slice() : null)),
    resultBlurPx: res.items.map((it) => (it.result ? it.result.blurPx : null)),
    draws,
    errors: env.errors.slice(),
  };
  pass.dispose();
  summary.poolInUseAfterDispose = pool.getStats().inUse;
  assert.deepEqual(summary.errors, [], 'mock GL reported no errors');
  assert.equal(summary.poolInUseAfterDispose, 0, 'all pooled FBO handles released');
  return summary;
}

function runBoth(options) {
  return {
    base: runPass(baselineModule.createElementFilterPass, options),
    next: runPass(branchModule.createElementFilterPass, options),
  };
}

function splitShadowChain(draws, shadowOrdinal = 0) {
  let seen = 0;
  for (let i = 0; i < draws.length; i += 1) {
    if (draws[i].role === 'shadow') {
      if (seen === shadowOrdinal) {
        let start = i - 1;
        while (start >= 0 && (draws[start].role === 'copy' || draws[start].role === 'down' || draws[start].role === 'up')) {
          start -= 1;
        }
        return { chain: draws.slice(start + 1, i), shadow: draws[i], shadowIndex: i };
      }
      seen += 1;
    }
  }
  throw new Error(`shadow ordinal ${shadowOrdinal} not found in draws`);
}

function assertChainSourcesLinked(chain, shadow, region) {
  assert.ok(chain.length >= 2, 'chain has copy + at least one kawase pass');
  assert.equal(chain[0].role, 'copy', 'chain head must remain copy');
  const halfW = Math.max(1, Math.ceil(region[2] / 2));
  const halfH = Math.max(1, Math.ceil(region[3] / 2));
  assert.deepEqual(chain[0].viewport, [0, 0, halfW, halfH], 'copy renders into the same half-res size');
  assert.equal(chain[0].src, 'snap', 'chain-head copy samples the unblurred snapshot');
  assert.notEqual(chain[0].dstTex, 'snap', 'chain-head copy never writes back into the snapshot');
  assert.equal(chain[0].u_offset, undefined, 'copy pass has no u_offset');
  for (let i = 1; i < chain.length; i += 1) {
    assert.equal(chain[i].src, chain[i - 1].dstTex, `chain pass ${i} samples previous pass output`);
    assert.equal(chain[i].role === 'down' || chain[i].role === 'up', true, `chain pass ${i} is kawase down/up`);
    assert.ok(Number.isFinite(chain[i].u_offset), `chain pass ${i} uploads finite u_offset`);
  }
  assert.equal(shadow.src, chain[chain.length - 1].dstTex, 'shadow composite samples final chain output');
  return { halfW, halfH };
}

function expectedEqOffsets(blurPx) {
  const halfW = 200;
  const plan = buildDualKawasePasses(blurPx, 1, { width: halfW, height: halfW }, { equivalentSigma: true });
  return plan.map((p) => p.offset);
}

function assertEqSigmaShadowOracle(run, blurPx, shadowOrdinal = 0) {
  const { chain, shadow } = splitShadowChain(run.draws, shadowOrdinal);
  assert.deepEqual(chain.map((d) => d.role), ['copy', 'down', 'up'], 'eq chain pass sequence is copy, down, up');
  assert.equal(chain.length, 3, 'eq chain has 3 draws');
  const { halfW, halfH } = assertChainSourcesLinked(chain, shadow, run.regions[0]);
  const plan = buildDualKawasePasses(blurPx, 1, { width: halfW, height: halfH }, { equivalentSigma: true });
  assert.equal(plan.length, 2, 'buildDualKawasePasses levels=1 eq returns 2 passes');
  assert.equal(chain[1].u_offset, plan[0].offset, 'down pass offset matches planner matchedOffset');
  assert.equal(chain[2].u_offset, plan[1].offset, 'up pass offset matches planner matchedOffset');
  assert.ok(Math.abs(chain[1].u_texelSize[0] - 1 / halfW) < 1e-12, 'down texelSize.x uses halfW');
  assert.ok(Math.abs(chain[1].u_texelSize[1] - 1 / halfH) < 1e-12, 'down texelSize.y uses halfH');
  assert.ok(Math.abs(chain[2].u_texelSize[0] - 1 / plan[0].width) < 1e-12, 'up texelSize.x samples down pass output width');
  assert.ok(Math.abs(chain[2].u_texelSize[1] - 1 / plan[0].height) < 1e-12, 'up texelSize.y samples down pass output height');
  return { chain, shadow };
}

test('M1102 oracle integrity: fixed 40-hex BASE_SHA, source sha256 pin, LF pure ESM, unchanged exports and fn.length', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.notEqual(BASE_SHA, 'HEAD');
  assert.notEqual(BASE_SHA, '5699ece117e65d0811f848a692c5931bb25b36ee');
  assert.equal(createHash('sha256').update(rawBaseline, 'utf8').digest('hex'), BASELINE_SOURCE_SHA256);
  assert.equal(typeof baselineModule.createElementFilterPass, 'function');

  const currentSource = readFileSync(path.join(REPO_ROOT, SOURCE_REL), 'utf8');
  assert.equal(currentSource.includes('\r'), false, 'filter-exec.mjs is pure LF');
  assert.equal(/(?:^|\n)\s*import\s[^;]*['"]node:/.test(currentSource), false, 'no node: static imports');
  assert.equal(/\brequire\s*\(/.test(currentSource), false, 'no CommonJS require');

  assert.deepEqual(Object.keys(branchModule).sort(), Object.keys(baselineModule).sort(), 'export names/count unchanged');
  for (const key of Object.keys(baselineModule)) {
    if (typeof baselineModule[key] === 'function') {
      assert.equal(branchModule[key].length, baselineModule[key].length, `fn.length unchanged for ${key}`);
    } else {
      assert.deepEqual(branchModule[key], baselineModule[key], `export value unchanged for ${key}`);
    }
  }
});

test('M1102 (a): unpinned blur=3 shadow chain drops 5->3 draws and total 7->5 with intact provenance/uniforms', () => {
  const css = 'drop-shadow(2px 3px 3px rgba(0, 0, 0, 0.4))';
  const { base, next } = runBoth({ filter: css });
  const bSplit = splitShadowChain(base.draws);
  assert.deepEqual(bSplit.chain.map((d) => d.role), ['copy', 'down', 'down', 'up', 'up']);
  assert.equal(bSplit.chain.length, 5, 'baseline chain is 5 draws');
  assert.equal(base.draws.length, 7, 'baseline total draws = 7');
  assert.equal(base.passCount, 7);
  assert.equal(base.itemPassCounts[0], 7);

  assert.equal(next.draws.length, 5, 'optimized total draws = 5');
  assert.equal(next.passCount, 5, 'passCount drops 7 -> 5');
  assert.equal(next.drawCalls, 5, 'drawCalls drops 7 -> 5');
  assert.equal(next.itemPassCounts[0], 5);
  assert.equal(next.itemShadowsApplied[0], 1);
  assert.deepEqual(next.regions, base.regions, 'element filter region unchanged');

  const { chain, shadow } = assertEqSigmaShadowOracle(next, 3);
  assert.equal(shadow.viewport.length, 4);
  assert.deepEqual(shadow.viewport, bSplit.shadow.viewport, 'shadow composite viewport unchanged');
  assert.deepEqual(shadow.u_uvRect, bSplit.shadow.u_uvRect, 'shadow composite samples full half-res UV rect just like baseline');
  assert.deepEqual(shadow.u_shadowColor, bSplit.shadow.u_shadowColor, 'shadow colour uniform unchanged');
  assert.ok(Math.abs(shadow.u_shadowAlpha - bSplit.shadow.u_shadowAlpha) < 1e-12, 'shadow alpha uniform unchanged');

  const bContent = base.draws[base.draws.length - 1];
  const nContent = next.draws[next.draws.length - 1];
  assert.equal(nContent.role, 'group');
  assert.equal(nContent.src, 'snap', 'content composite still samples the sharp snapshot, not the blurred shadow');
  assert.notEqual(nContent.src, shadow.src);
  for (const key of ['u_opacity', 'u_filterAlpha', 'u_filterStepCount', 'u_matrix', 'u_quadSizePx', 'u_radius', 'u_layerSizePx', 'u_contentOffsetPx', 'u_viewport', 'u_uvRect']) {
    assert.deepEqual(nContent[key], bContent[key], `content composite ${key} identical to baseline`);
  }
  assert.deepEqual(chain[0].viewport, bSplit.chain[0].viewport, 'halfW/halfH identical to baseline copy target');

  for (const boundaryBlur of [1.5, 2, 4]) {
    const r = runBoth({ filter: `drop-shadow(2px 3px ${boundaryBlur}px rgba(10, 20, 30, 0.5))` });
    assert.equal(r.base.passCount, 7);
    assert.equal(r.next.passCount, 5, `blur=${boundaryBlur} boundary hits 3-draw chain`);
    assertEqSigmaShadowOracle(r.next, boundaryBlur);
    const nb = splitShadowChain(r.next.draws).shadow;
    const bb = splitShadowChain(r.base.draws).shadow;
    assert.deepEqual(nb.u_shadowColor, bb.u_shadowColor);
    assert.deepEqual(nb.viewport, bb.viewport);
  }

  const eightItems = Array.from({ length: 8 }, (_, i) => makeItem('drop-shadow(0px 2px 3px rgba(0, 0, 0, 0.4))', {
    nodeId: 100 + i,
    bounds: [20 + i * 36, 20, 24, 20],
    rect: [20 + i * 36, 20, 24, 20],
  }));
  const multi = runBoth({ items: eightItems });
  assert.equal(multi.base.draws.length, 56, '8 small shadows baseline: 8 * 7 = 56 draws');
  assert.equal(multi.next.draws.length, 40, '8 small shadows optimized: 8 * 5 = 40 draws (saves 16 draws)');
  assert.equal(multi.next.passCount, 40);
  for (let i = 0; i < 8; i += 1) {
    assert.equal(multi.next.itemPassCounts[i], 5);
    assert.equal(multi.next.itemShadowsApplied[i], 1);
    assert.deepEqual(multi.next.regions[i], multi.base.regions[i]);
  }
});

test('M1102 (b): explicit levels pins (callOpts, options.levels, blurConfig.levels, item.levels, ctx) never trigger', () => {
  const css = 'drop-shadow(2px 3px 3px rgba(0, 0, 0, 0.4))';
  const pinCases = [
    { label: 'callOpts.levels=2', options: { filter: css, callOpts: { levels: 2 } } },
    { label: 'apply callOpts.levels=2', options: { filter: css, callOpts: { levels: 2 }, mode: 'apply' } },
    { label: 'factory options.levels=2', options: { filter: css, factory: { levels: 2 } } },
    { label: 'factory blurConfig.levels=2', options: { filter: css, factory: { blur: { levels: 2 } } } },
    { label: 'item.levels=2', options: { filter: css, itemOverrides: { levels: 2 } } },
    { label: 'composite ctx levels=2 passthrough', options: { filter: css, mode: 'composite-ctx', ctxOpts: { levels: 2 } } },
    { label: 'snapshot present levels=2', options: { filter: css, mode: 'apply', callOpts: { levels: 2, earlyRelease: true } } },
  ];
  for (const pc of pinCases) {
    const { base, next } = runBoth(pc.options);
    assert.deepEqual(next.draws, base.draws, `${pc.label}: full draw sequence + uniforms match baseline`);
    assert.equal(next.passCount, 7, `${pc.label}: passCount stays 7`);
    assert.equal(next.draws.length, 7, `${pc.label}: total draws stay 7`);
    const sp = splitShadowChain(next.draws);
    assert.deepEqual(sp.chain.map((d) => d.role), ['copy', 'down', 'down', 'up', 'up'], `${pc.label}: 5 chain draws`);
  }

  const levels3 = runBoth({ filter: css, callOpts: { levels: 3 } });
  assert.deepEqual(levels3.next.draws, levels3.base.draws);
  assert.equal(levels3.next.passCount, 9, 'explicit levels:3 keeps 7 chain draws + shadow + composite = 9');
  const blurConfigLevels3 = runBoth({ filter: css, factory: { blur: { levels: 3 } } });
  assert.equal(blurConfigLevels3.next.passCount, 9);

  // Cache-key isolation: interleave unpinned blur=3 (levels=1 eq=true), explicit
  // levels:1 (levels=1 eq=false), and unpinned blur=3 again on fresh GL contexts
  // so module-level DUAL_KAWASE_PLAN_CACHE must not collide levels=1 keys.
  const firstEq = runPass(branchModule.createElementFilterPass, { filter: css });
  const explicitOne = runBoth({ filter: css, callOpts: { levels: 1 } });
  const secondEq = runPass(branchModule.createElementFilterPass, { filter: css });
  assertEqSigmaShadowOracle(firstEq, 3);
  assertEqSigmaShadowOracle(secondEq, 3);
  assert.deepEqual(explicitOne.next.draws, explicitOne.base.draws, 'explicit levels:1 still matches baseline');
  assert.equal(explicitOne.next.passCount, 5);
  const nonEqSplit = splitShadowChain(explicitOne.next.draws);
  assert.deepEqual(nonEqSplit.chain.map((d) => d.role), ['copy', 'down', 'up']);
  assert.deepEqual(nonEqSplit.chain.slice(1).map((d) => d.u_offset), [0.5, 0.5], 'levels:1 non-eq keeps default offsets 0.5');
  const eqSplit = splitShadowChain(firstEq.draws);
  assert.notDeepEqual(
    eqSplit.chain.slice(1).map((d) => d.u_offset),
    nonEqSplit.chain.slice(1).map((d) => d.u_offset),
    'levels=1 equivalentSigma offsets differ from plain levels=1 offsets (distinct cache keys)',
  );
});

test('M1102 (c): shadow radii outside [1.5, 4] (8px, 22px, 1px, 4.5px) and blur=0 match baseline exactly', () => {
  for (const blur of [8, 22, 1, 4.5, 5, 1.49, 4.01]) {
    const { base, next } = runBoth({ filter: `drop-shadow(2px 3px ${blur}px rgba(244, 196, 77, 0.35))` });
    assert.equal(next.passCount, base.passCount, `blur=${blur} passCount unchanged`);
    assert.equal(next.draws.length, base.draws.length, `blur=${blur} draw count unchanged`);
    assert.deepEqual(next.draws, base.draws, `blur=${blur} pass sequence and uniforms identical to baseline`);
    const sp = splitShadowChain(next.draws);
    assert.equal(sp.chain.length, 5, `blur=${blur} keeps 5-draw kawase chain`);
  }
  const zero = runBoth({ filter: 'drop-shadow(2px 5px 0px rgba(0, 0, 0, 0.5))' });
  assert.equal(zero.next.passCount, 2, 'blur=0 skips shadow blur chain (2 draws)');
  assert.deepEqual(zero.next.draws, zero.base.draws);

  const scaledSmall = runBoth({ filter: 'drop-shadow(2px 3px 6px rgba(0, 0, 0, 0.4))', factory: { blurScale: 0.5 } });
  assert.equal(scaledSmall.next.passCount, 5, 'blurScale scales device blurPxShadow: 6*0.5=3 -> eq path');
  assertEqSigmaShadowOracle(scaledSmall.next, 3);
  const scaledLarge = runBoth({ filter: 'drop-shadow(2px 3px 16px rgba(0, 0, 0, 0.4))', factory: { blurScale: 0.5 } });
  assert.equal(scaledLarge.next.passCount, 7, 'blurScale 16*0.5=8 stays above threshold');
  assert.deepEqual(scaledLarge.next.draws, scaledLarge.base.draws);
});

test('M1102 (d): non-drop-shadow blur(), gaussian algorithm, and custom blur executor stay baseline-identical', () => {
  for (const blur of [1.5, 2, 3, 4]) {
    const { base, next } = runBoth({ filter: `blur(${blur}px)` });
    assert.equal(next.passCount, 6, `content blur(${blur}px) keeps 5 chain + 1 composite = 6 passes`);
    assert.deepEqual(next.draws, base.draws, `content blur(${blur}px) draws identical to baseline`);
  }

  const combo = runBoth({ filter: 'drop-shadow(4px 2px 3px rgba(0, 0, 0, 0.4)) blur(3px)' });
  assert.equal(combo.base.passCount, 12);
  assert.equal(combo.next.passCount, 10, 'combined drop-shadow(3) + blur(3): only shadow chain drops 5 -> 3');
  assert.deepEqual(combo.next.regions, combo.base.regions);
  const bShadowSplit = splitShadowChain(combo.base.draws, 0);
  const nShadowSplit = splitShadowChain(combo.next.draws, 0);
  assertEqSigmaShadowOracle(combo.next, 3);
  assert.deepEqual(nShadowSplit.shadow.viewport, bShadowSplit.shadow.viewport);
  assert.deepEqual(nShadowSplit.shadow.u_shadowAlpha, bShadowSplit.shadow.u_shadowAlpha);

  // After the shadow draw, the content blur chain starts on the sharp content
  // working texture. Its pass sequence and uniforms must equal the baseline's.
  const bContentStart = bShadowSplit.shadowIndex + 1;
  const nContentStart = nShadowSplit.shadowIndex + 1;
  const bContentChain = combo.base.draws.slice(bContentStart, bContentStart + 5);
  const nContentChain = combo.next.draws.slice(nContentStart, nContentStart + 5);
  assert.deepEqual(nContentChain.map((d) => d.role), ['copy', 'down', 'down', 'up', 'up'], 'content blur keeps 5-draw 2-level chain');
  assert.deepEqual(nContentChain.map((d) => d.role), bContentChain.map((d) => d.role));
  assert.deepEqual(nContentChain.map((d) => d.u_offset), bContentChain.map((d) => d.u_offset), 'content blur offsets unchanged');
  assert.deepEqual(nContentChain.map((d) => d.viewport), bContentChain.map((d) => d.viewport), 'content blur viewports unchanged');
  assert.deepEqual(combo.next.draws[combo.next.draws.length - 1].u_matrix, combo.base.draws[combo.base.draws.length - 1].u_matrix);

  const gauss = runBoth({ filter: 'drop-shadow(2px 3px 3px rgba(0, 0, 0, 0.4))', callOpts: { algorithm: 'gaussian' } });
  assert.deepEqual(gauss.next.draws, gauss.base.draws, 'gaussian algorithm never takes kawase eq path');

  const makeCustom = (calls) => (opts) => {
    calls.push({ blurPx: opts.blurPx, region: opts.region.slice() });
    return { passCount: 2, drawCalls: 2 };
  };
  const baseCalls = [];
  const nextCalls = [];
  const customBase = runPass(baselineModule.createElementFilterPass, { filter: 'blur(3px)', factory: { blur: makeCustom(baseCalls) } });
  const customNext = runPass(branchModule.createElementFilterPass, { filter: 'blur(3px)', factory: { blur: makeCustom(nextCalls) } });
  assert.equal(customNext.passCount, customBase.passCount);
  assert.deepEqual(nextCalls, baseCalls);
  assert.equal(nextCalls.length, 1);
});

test('M1102 (e): 1-level equivalentSigma plan variance matches 2-level variance (<1e-9) for blur 1.5..4', () => {
  // Same device-px variance model as test/air-composite/backdrop-perf-budget.test.mjs:138.
  const variance = (blurPx, levels, equivalentSigma, winW = 400) => {
    const halfW = Math.ceil(winW / 2);
    const chain = buildDualKawasePasses(blurPx, levels, { width: halfW, height: halfW }, { equivalentSigma });
    let v = 0.25;
    let prevOutW = halfW;
    for (const p of chain) {
      const devPerTexel = winW / prevOutW;
      const step = p.offset + 0.5;
      if (p.kind === 'down') {
        v += 0.5 * step * step * devPerTexel * devPerTexel;
      } else {
        v += (16 / 12) * step * step * devPerTexel * devPerTexel;
      }
      prevOutW = p.width;
    }
    return v;
  };

  for (const blurPx of [1.5, 2, 3, 4]) {
    const plan1 = buildDualKawasePasses(blurPx, 1, { width: 200, height: 200 }, { equivalentSigma: true });
    assert.equal(plan1.length, 2);
    assert.deepEqual(plan1.map((p) => p.kind), ['down', 'up']);
    const strength = Math.max(0.5, Math.min(8, (blurPx / 8) || 1));
    const expectedT = Math.max(0.5, Math.sqrt(1 + 4 * (1 + 0.5 * strength) ** 2) - 0.5);
    assert.equal(plan1[0].offset, expectedT, `blurPx=${blurPx} down offset is exact t`);
    assert.equal(plan1[1].offset, expectedT, `blurPx=${blurPx} up offset is exact t`);
    assert.deepEqual(plan1.map((p) => p.offset), expectedEqOffsets(blurPx));

    const baselineVar = variance(blurPx, 2, false);
    const reducedVar = variance(blurPx, 1, true);
    assert.ok(Math.abs(reducedVar - baselineVar) / baselineVar < 1e-9,
      `blurPx=${blurPx}: relative variance error ${Math.abs(reducedVar - baselineVar) / baselineVar} < 1e-9`);
    assert.ok(Math.abs(Math.sqrt(reducedVar) - Math.sqrt(baselineVar)) < 1e-9, `blurPx=${blurPx}: sigma preserved`);
  }

  const plainOne = buildDualKawasePasses(3, 1, { width: 200, height: 200 });
  assert.deepEqual(plainOne.map((p) => p.offset), [0.5, 0.5], 'planner default levels=1 without equivalentSigma untouched');
  assert.equal(buildDualKawasePasses(3, 2, { width: 200, height: 200 }).length, 4, 'planner default levels=2 untouched');
});

test('M1102 (f): negative mutation controls — broken chains, wrong offsets, and violated pins are rejected', () => {
  const css = 'drop-shadow(2px 3px 3px rgba(0, 0, 0, 0.4))';
  const good = runPass(branchModule.createElementFilterPass, { filter: css });
  assertEqSigmaShadowOracle(good, 3);

  // Mutation 1: drop the up pass from the chain (2-draw broken chain).
  const missingUp = structuredClone(good);
  missingUp.draws.splice(2, 1);
  assert.throws(() => assertEqSigmaShadowOracle(missingUp, 3), 'dropping up pass must fail oracle');

  // Mutation 2: re-insert a 4th/5th legacy pass so chain is 5 draws while claiming 3.
  const paddedFive = structuredClone(good);
  const extraDown = { ...paddedFive.draws[1] };
  paddedFive.draws.splice(2, 0, extraDown, extraDown);
  assert.throws(() => assertEqSigmaShadowOracle(paddedFive, 3), '5-draw legacy chain must fail 3-draw oracle');

  // Mutation 3: corrupt u_offset on the down pass to legacy 0.5.
  const wrongOffset = structuredClone(good);
  wrongOffset.draws[1].u_offset = 0.5;
  assert.throws(() => assertEqSigmaShadowOracle(wrongOffset, 3), 'unmatched u_offset must fail oracle');

  // Mutation 4: break texture provenance (shadow samples snapshot instead of blurred chain output).
  const wrongSource = structuredClone(good);
  wrongSource.draws[3].src = 'snap';
  assert.throws(() => assertEqSigmaShadowOracle(wrongSource, 3), 'shadow sampling snapshot must fail provenance check');

  // Mutation 5: copy target viewport changed (no longer halfW/halfH of region).
  const wrongHalf = structuredClone(good);
  wrongHalf.draws[0].viewport = [0, 0, 94, 54];
  assert.throws(() => assertEqSigmaShadowOracle(wrongHalf, 3), 'wrong half-res copy target must fail oracle');

  // Mutation 6: ignoring an explicit levels:2 pin — feed unpinned 3-draw output to the
  // pinned contract (or vice versa) and verify the mismatch throws.
  const pinned = runBoth({ filter: css, callOpts: { levels: 2 } });
  assert.throws(
    () => assert.deepEqual(pinned.next.draws, good.draws),
    'explicit levels:2 output must NOT equal unpinned 3-draw output',
  );
  assert.throws(
    () => assertEqSigmaShadowOracle(pinned.next, 3),
    'explicit levels:2 run (5 chain draws) must fail 1-level eq oracle',
  );

  // Mutation 7: cache collision simulation — plain levels=1 offsets must fail eq offset oracle.
  const plainOneLevels = runBoth({ filter: css, callOpts: { levels: 1 } });
  assert.throws(
    () => assertEqSigmaShadowOracle(plainOneLevels.next, 3),
    'plain levels:1 offsets [0.5, 0.5] must fail eq offset assertion',
  );

  // Mutation 8: thresholds — 1px (below 1.5) and 22px (above 4) must not satisfy 3-draw oracle.
  for (const b of [1, 22]) {
    const outOfBand = runPass(branchModule.createElementFilterPass, { filter: `drop-shadow(2px 3px ${b}px rgba(0,0,0,0.5))` });
    assert.throws(() => assertEqSigmaShadowOracle(outOfBand, b), `blur=${b} outside [1.5,4] must not satisfy eq oracle`);
  }
});
