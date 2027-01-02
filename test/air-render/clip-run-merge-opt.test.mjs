// M1093 CLIPRUNMERGE: under shaderOnlyClip (default builtin AIR program) the fragment
// shader resolves clipping per instance from flat attributes (aClipRect, aParams.w
// CLIP_PATH flag, aParams.z slot -> uClipTable). _drawInstanceRange must draw a whole
// contiguous range in ONE gl.drawArraysInstanced without splitting on CLIP_PATH flag
// transitions. Custom programs / non-builtin shader paths keep the exact baseline
// stencil clip GL sequence byte-for-byte.
// Baseline oracle: fixed 40-char commit dc732abfec7d747f60e31134609a7ce5249cb24c.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

import { createWebGL2Renderer, WebGL2InstancedRenderer } from '../../src/air-render/renderer.mjs';
import { ClipShapeTableBuilder, groupInstances, writeRenderInstance } from '../../src/air-render/batch.mjs';
import { INSTANCE_FLAGS, MAIN_FRAGMENT_SHADER } from '../../src/air-render/shaders.mjs';
import { INSTANCE_ATTRIBS, INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';

const BASELINE_COMMIT = 'dc732abfec7d747f60e31134609a7ce5249cb24c';
const BASELINE_SOURCE_SHA256 = 'a9227ca2184a46c77c314082c3c17ece1366bcd06461ec07c1704493dc3af391';
const BASELINE_SOURCE_BYTES = 221653;
const CLIP = INSTANCE_FLAGS.CLIP_PATH;
const PARAMS_OFFSET = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
const WORDS_PER_INSTANCE = INSTANCE_ATTRIBS.reduce((sum, a) => sum + a.size, 0);

const WORKTREE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const RENDERER_DIR = path.join(WORKTREE_ROOT, 'src', 'air-render');

function toDataUrlModule(source) {
  const rewritten = source.replace(/((?:from|import)\s*['"])(\.[^'"]+)(['"])/g, (_m, pre, rel, post) => {
    const abs = path.resolve(RENDERER_DIR, rel).replace(/\\/g, '/');
    return `${pre}${pathToFileURL(abs).href}${post}`;
  });
  return `data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`;
}

async function loadBaselineRenderer() {
  const rawBytes = execFileSync('git', ['show', `${BASELINE_COMMIT}:src/air-render/renderer.mjs`], {
    cwd: WORKTREE_ROOT,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const catSize = Number(execFileSync('git', ['cat-file', '-s', `${BASELINE_COMMIT}:src/air-render/renderer.mjs`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim());
  assert.equal(catSize, BASELINE_SOURCE_BYTES, 'pinned baseline blob has exact non-zero byte size (git cat-file -s)');
  assert.ok(catSize > 0);
  assert.equal(createHash('sha256').update(rawBytes).digest('hex'), BASELINE_SOURCE_SHA256);
  return import(toDataUrlModule(rawBytes.toString('utf8')));
}

function snapshotValue(value) {
  if (ArrayBuffer.isView(value)) return { view: value.constructor.name, values: Array.from(value) };
  if (Array.isArray(value)) return value.map(snapshotValue);
  if (value && typeof value === 'object') {
    if (value.__mockGlObject) {
      const out = { mock: value.kind, id: value.id };
      if (value.program !== undefined) out.program = value.program;
      if (value.name !== undefined) out.name = value.name;
      return out;
    }
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = snapshotValue(value[key]);
    return out;
  }
  return value;
}

function glTrace(gl) {
  return gl.calls.map((c) => [c.method, c.args.map(snapshotValue), snapshotValue(c.result)]);
}

function f32Bits(value) {
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  f32[0] = value;
  return u32[0];
}

function f32FromBits(bits) {
  return new Float32Array(new Uint32Array([bits]).buffer)[0];
}

function polygonClip(ox, oy) {
  return {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [
      { x: ox, y: oy },
      { x: ox + 80, y: oy + 15 },
      { x: ox + 20, y: oy + 80 },
    ],
  };
}

function circleClip(cx, cy, r) {
  return { type: 'circle', center: { x: cx, y: cy }, radius: r };
}

function boxSpec(extra = {}) {
  return {
    kind: RENDER_KIND.BOX,
    rect: [10, 10, 100, 100],
    color: [0.2, 0.6, 0.9, 1],
    borderWidth: 1,
    borderColor: [0, 0, 0, 1],
    ...extra,
  };
}

function buildFixture() {
  const shapes = [
    polygonClip(0, 0),
    circleClip(30, 30, 28),
    polygonClip(18, 8),
    circleClip(45, 50, 30),
    polygonClip(36, 4),
    circleClip(60, 40, 26),
  ];
  const specs = [];
  for (let i = 0; i < 12; i += 1) {
    specs.push(boxSpec({
      rect: [i * 20 + 4, (i % 4) * 8 + 4, 64, 64],
      color: [(i % 5) / 4 + 0.1, 0.3, 0.7, 0.9],
      ...(i % 3 === 0 ? { clipRect: [i * 20, 0, 48, 120] } : {}),
      ...(i % 2 === 1 ? { resolvedClipPath: shapes[Math.floor(i / 2)] } : {}),
    }));
  }
  const grouped = groupInstances(specs);
  const instances = grouped.instances;
  const clipTable = grouped.clipTable;
  assert.equal(grouped.count, 12, 'fixture packs 1 instance per spec without shadow/border expansion');
  for (let i = 0; i < 12; i += 1) {
    const flags = Math.round(instances[i * INSTANCE_STRIDE_FLOATS + PARAMS_OFFSET + 3]);
    assert.equal(flags & CLIP, i % 2 === 1 ? CLIP : 0, `fixture instance ${i} CLIP_PATH parity`);
  }
  for (let k = 0; k < 5; k += 1) {
    const a = Math.round(instances[(2 * k + 1) * INSTANCE_STRIDE_FLOATS + PARAMS_OFFSET + 2]);
    const b = Math.round(instances[(2 * k + 3) * INSTANCE_STRIDE_FLOATS + PARAMS_OFFSET + 2]);
    assert.notEqual(a, b, 'adjacent clipped instances use distinct clip slots');
  }
  assert.ok(Array.isArray(grouped.batches));
  assert.equal(grouped.batches.length, 1, 'computeBatchesInto (via groupInstances) produces 1 batch');
  assert.equal(grouped.batches[0].count, 12);
  const batchesInfo = [{ firstInstance: grouped.batches[0].firstInstance, count: grouped.batches[0].count }];

  // Map actual clip slot numbers to the shape source for CPU coverage simulation.
  const slotShape = new Map();
  for (let i = 0; i < 12; i += 1) {
    if (i % 2 === 0) continue;
    const slot = Math.round(instances[i * INSTANCE_STRIDE_FLOATS + PARAMS_OFFSET + 2]);
    slotShape.set(slot, shapes[Math.floor(i / 2)]);
  }

  return {
    instances,
    count: 12,
    clipTable,
    batchesInfo,
    shapes,
    slotShape,
    plan: { instances, count: 12, clipTable, batchesInfo },
  };
}

function expectedWordsFor(instances, first, n) {
  const out = [];
  for (let i = first; i < first + n; i += 1) {
    const row = [];
    for (const attrib of INSTANCE_ATTRIBS) {
      for (let k = 0; k < attrib.size; k += 1) {
        row.push(f32Bits(instances[i * INSTANCE_STRIDE_FLOATS + attrib.offsetFloats + k]));
      }
    }
    out.push(row);
  }
  return out;
}

function readInstanceWords(draw, location, instanceIndex) {
  const attrib = draw.vaoAttribs.find((a) => a.location === location);
  if (!attrib) return null;
  const bytes = attrib.buffer.bytes;
  const byteBase = attrib.offset + Math.floor(instanceIndex / (attrib.divisor || 1)) * (attrib.stride || 0);
  return Array.from(new Uint32Array(bytes.buffer, bytes.byteOffset + byteBase, attrib.size));
}

function instancedRecords(gl) {
  return gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
}

function allInstancedRecords(gl) {
  return gl.state.draws.map((d) => ({ type: d.type, mode: d.mode, first: d.first, count: d.count, instances: d.instances }));
}

function wordsPerInstanceFromDraws(gl) {
  const out = [];
  for (const draw of instancedRecords(gl)) {
    for (let inst = 0; inst < draw.instances; inst += 1) {
      const words = [];
      for (const attrib of INSTANCE_ATTRIBS) words.push(...readInstanceWords(draw, attrib.location, inst));
      out.push(words);
    }
  }
  return out;
}

function readTexture(tex) {
  if (!tex) return null;
  return {
    id: tex.id,
    width: tex.width,
    height: tex.height,
    uploads: (tex.uploads || []).map((args) => {
      const last = args[args.length - 1];
      return ArrayBuffer.isView(last) ? Array.from(last) : null;
    }),
  };
}

function readStateSnapshot(gl, r) {
  const uniforms = {};
  for (const key of Object.keys(gl.state).sort()) {
    if (key.startsWith('uniform_')) uniforms[key] = snapshotValue(gl.state[key]);
  }
  const textureUnits = {};
  for (const [unit, map] of Array.from(gl.state.textureUnits.entries()).sort((a, b) => a[0] - b[0])) {
    const tex = map[gl.TEXTURE_2D];
    textureUnits[String(unit - gl.TEXTURE0)] = tex ? tex.id : null;
  }
  return {
    enabledCaps: Array.from(gl.state.enabledCaps).sort((a, b) => a - b),
    blendFunc: snapshotValue(gl.state.blendFunc),
    blendEquation: gl.state.blendEquation,
    blendEquationAlpha: gl.state.blendEquationAlpha,
    colorMask: gl.state.colorMask.slice(),
    stencilMask: gl.state.stencilMask,
    stencilFunc: { ...gl.state.stencilFunc },
    stencilOp: { ...gl.state.stencilOp },
    scissor: gl.state.scissor ? gl.state.scissor.slice() : null,
    uniforms,
    textureUnits,
    clipTableTextures: r._clipStateList.map((s) => readTexture(s.texture)),
  };
}

function extractUniformFloatWords(gl) {
  const out = [];
  for (const call of gl.calls) {
    if (!call.method.startsWith('uniform')) continue;
    const loc = call.args[0];
    out.push(loc && loc.name ? loc.name : String(loc));
    for (let i = 1; i < call.args.length; i += 1) {
      const v = call.args[i];
      out.push(typeof v === 'number' ? f32Bits(v) : snapshotValue(v));
    }
  }
  return out;
}

function statsSummary(stats) {
  return {
    drawCalls: stats.drawCalls,
    instanceCount: stats.instanceCount,
    clippedInstances: stats.clippedInstances,
    clipChanges: stats.clipChanges,
    skippedInstances: stats.skippedInstances,
    skippedBatches: stats.skippedBatches,
    splitBatches: stats.splitBatches,
    programSwitches: stats.programSwitches,
    drawCallsByReason: { ...stats.drawCallsByReason },
  };
}

function runPlan(renderer, plan, drawPlanOpts) {
  renderer.beginFrame({ clear: true, color: [0.1, 0.2, 0.3, 1] });
  const stats = renderer.drawPlan(plan, undefined, drawPlanOpts);
  const summary = statsSummary(stats);
  const frameProgramIsBuiltin = renderer._frameProgram === renderer.program;
  const vaoBound = renderer._vaoBoundThisFrame;
  renderer.endFrame();
  return { summary, frameProgramIsBuiltin, vaoBound };
}

// CPU mirror of MAIN_FRAGMENT_SHADER main() clip gate (shaders.mjs:1011-1021):
// aClipRect discard when w>=0 && h>=0, plus per-instance CLIP_PATH shape coverage via slot.
function fragmentClipPass(words, slotShape, x, y) {
  const clipRectOffset = 8 * 4;
  const paramsOffset = 5 * 4;
  const cx = f32FromBits(words[clipRectOffset]);
  const cy = f32FromBits(words[clipRectOffset + 1]);
  const cw = f32FromBits(words[clipRectOffset + 2]);
  const ch = f32FromBits(words[clipRectOffset + 3]);
  if (cw >= 0 && ch >= 0 && (x < cx || y < cy || x > cx + cw || y > cy + ch)) return false;
  const slot = Math.round(f32FromBits(words[paramsOffset + 2]));
  const flags = Math.round(f32FromBits(words[paramsOffset + 3]));
  if ((flags & CLIP) === 0) return true;
  const shape = slotShape.get(slot);
  if (!shape) return false;
  if (shape.type === 'circle') {
    return Math.hypot(x - shape.center.x, y - shape.center.y) < shape.radius;
  }
  let winding = 0;
  const pts = shape.points;
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    if (a.y <= y) {
      if (b.y > y && (b.x - a.x) * (y - a.y) - (x - a.x) * (b.y - a.y) > 0) winding += 1;
    } else if (b.y <= y && (b.x - a.x) * (y - a.y) - (x - a.x) * (b.y - a.y) < 0) {
      winding -= 1;
    }
  }
  return winding !== 0;
}

function renderReferencePixels(perInstanceWords, slotShape, width, height) {
  const pixels = new Float32Array(width * height * 4);
  for (const words of perInstanceWords) {
    const x0 = f32FromBits(words[0]);
    const y0 = f32FromBits(words[1]);
    const w = f32FromBits(words[2]);
    const h = f32FromBits(words[3]);
    const color = [f32FromBits(words[16]), f32FromBits(words[17]), f32FromBits(words[18]), f32FromBits(words[19])];
    for (let py = 0; py < height; py += 1) {
      for (let px = 0; px < width; px += 1) {
        const sx = px + 0.5;
        const sy = py + 0.5;
        if (sx < x0 || sx > x0 + w || sy < y0 || sy > y0 + h) continue;
        if (!fragmentClipPass(words, slotShape, sx, sy)) continue;
        const idx = (py * width + px) * 4;
        const a = color[3];
        pixels[idx] = color[0] * a + pixels[idx] * (1 - a);
        pixels[idx + 1] = color[1] * a + pixels[idx + 1] * (1 - a);
        pixels[idx + 2] = color[2] * a + pixels[idx + 2] * (1 - a);
        pixels[idx + 3] = a + pixels[idx + 3] * (1 - a);
      }
    }
  }
  const out = new Uint8Array(pixels.length);
  for (let i = 0; i < pixels.length; i += 1) out[i] = Math.round(Math.max(0, Math.min(1, pixels[i])) * 255);
  return out;
}

function executeScenario(createRenderer, { plan, mode = 'default', directCalls = [] }) {
  const gl = createMockGL2();
  const customProgram = gl.createProgram();
  const opts = mode === 'custom-ctor-program'
    ? { gl, width: 800, height: 600, dpr: 1, program: customProgram }
    : mode === 'custom-shader-source'
      ? { gl, width: 800, height: 600, dpr: 1, fragmentShader: MAIN_FRAGMENT_SHADER }
      : { gl, width: 800, height: 600, dpr: 1 };
  const r = createRenderer(opts);
  try {
    if (mode === 'disable-flag') r._builtinShaderClipActive = false;
    const batches = [];
    const directResults = [];

    if (mode === 'per-batch-foreign-program') {
      r.beginFrame({ clear: false });
      batches.push(statsSummary(r.drawPlan({ ...plan, batchesInfo: [{ firstInstance: 0, count: plan.count, program: customProgram }] })));
      r.endFrame();
      r.beginFrame({ clear: false });
      r._useProgramTracked(customProgram);
      r._drawInstanceRange(0, plan.count, plan.instances, plan.clipTable, customProgram);
      batches.push(statsSummary(r._stats));
      r.endFrame();
    } else if (directCalls.length > 0) {
      r.beginFrame({ clear: false });
      r._ensureVaoBound();
      r._useProgramTracked(r.program);
      for (const [first, n, hint, useForeignProgram] of directCalls) {
        const prog = useForeignProgram ? customProgram : r.program;
        if (useForeignProgram) r._useProgramTracked(prog);
        r._drawInstanceRange(first, n, plan.instances, plan.clipTable, prog, hint);
        directResults.push({ first, n, stats: statsSummary(r._stats) });
      }
      r.endFrame();
    } else {
      batches.push(runPlan(r, plan));
    }

    return {
      trace: glTrace(gl),
      draws: allInstancedRecords(gl),
      instancedSizes: instancedRecords(gl).map((d) => d.instances),
      perInstanceWords: wordsPerInstanceFromDraws(gl),
      uniformTrace: extractUniformFloatWords(gl),
      state: readStateSnapshot(gl, r),
      batches,
      directResults,
      hasStencilMaskDraws: gl.state.draws.some((d) => d.type === 'drawArrays'),
      stencilCalls: gl.calls.filter((c) => c.method.startsWith('stencil')).map((c) => c.method),
      programs: gl.state.draws.filter((d) => d.type === 'drawArraysInstanced').map((d) => d.program && d.program.id),
      rendererProgramId: r.program.id,
      vaoId: r.vao.id,
    };
  } finally {
    r.dispose();
  }
}

function loadMutant(currentSource, label, mutateFnBody) {
  const fnStart = currentSource.indexOf('  _drawInstanceRange(first, n, uploadData, clipTableRef, program, hasClipHint) {');
  const fnEnd = currentSource.indexOf('  _scanBatchInstances(instances, first, n) {', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'located _drawInstanceRange in live source');
  const body = currentSource.slice(fnStart, fnEnd);
  const mutated = mutateFnBody(body);
  assert.notEqual(mutated, body, `${label}: mutation pattern matched inside _drawInstanceRange`);
  const fullSource = currentSource.slice(0, fnStart) + mutated + currentSource.slice(fnEnd);
  return import(toDataUrlModule(fullSource));
}

test('M1093 oracle integrity: fixed 40-hex BASELINE_COMMIT, git cat-file size, sha256 pin, unchanged exports/prototype/arities and LF pure ESM', async () => {
  assert.match(BASELINE_COMMIT, /^[0-9a-f]{40}$/);
  const baseline = await loadBaselineRenderer();
  const currentModule = await import('../../src/air-render/renderer.mjs');
  assert.deepStrictEqual(Object.keys(currentModule).sort(), Object.keys(baseline).sort());
  for (const key of Object.keys(baseline)) {
    if (typeof baseline[key] === 'function') assert.equal(currentModule[key].length, baseline[key].length, `${key}.length unchanged`);
  }
  const protoNames = Object.getOwnPropertyNames(baseline.WebGL2InstancedRenderer.prototype);
  assert.deepStrictEqual(Object.getOwnPropertyNames(WebGL2InstancedRenderer.prototype), protoNames);
  for (const name of protoNames) {
    const b = Object.getOwnPropertyDescriptor(baseline.WebGL2InstancedRenderer.prototype, name).value;
    const c = Object.getOwnPropertyDescriptor(WebGL2InstancedRenderer.prototype, name).value;
    if (typeof b === 'function') assert.equal(c.length, b.length, `prototype.${name}.length unchanged`);
  }
  assert.equal(WebGL2InstancedRenderer.prototype._drawInstanceRange.length, 6);
  assert.equal(createWebGL2Renderer.length, baseline.createWebGL2Renderer.length);
  const src = readFileSync(path.join(RENDERER_DIR, 'renderer.mjs'), 'utf8');
  assert.equal(src.includes('\r'), false, 'renderer.mjs uses pure LF line endings');
  assert.equal(/from\s+['"]node:/.test(src), false, 'renderer.mjs has zero node: imports');
  assert.equal(/\beval\s*\(|new\s+Function\s*\(/.test(src), false, 'renderer.mjs uses no eval / new Function');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float clipCov = ((flags & FLAG_CLIP_PATH) != 0)'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('flat in float vClipSlot;'));
});

test('M1093 (a) 12 alternating CLIP_PATH instances with distinct slots merge to 1 drawArraysInstanced (baseline: 12) with identical bytes/uniforms/textures/pixels', async () => {
  const baseline = await loadBaselineRenderer();
  const fx = buildFixture();

  const cur = executeScenario(createWebGL2Renderer, { plan: fx.plan });
  const base = executeScenario(baseline.createWebGL2Renderer, { plan: fx.plan });

  assert.deepEqual(fx.batchesInfo, [{ firstInstance: 0, count: 12 }], 'computeBatchesInto emits 1 batch of 12');
  assert.deepEqual(cur.instancedSizes, [12], 'optimized shaderOnlyClip issues exactly one drawArraysInstanced(count=12)');
  assert.equal(cur.batches[0].summary.drawCalls, 1);
  assert.equal(cur.batches[0].summary.instanceCount, 12);

  assert.deepEqual(base.instancedSizes, new Array(12).fill(1), 'baseline split alternating CLIP_PATH into 12 runs of 1');
  assert.equal(base.batches[0].summary.drawCalls, 12);

  assert.ok(!cur.draws.some((d) => d.type === 'drawArrays'), 'no non-instanced stencil mask draws on builtin path');
  assert.deepEqual(cur.stencilCalls, [], 'builtin path issues zero stencil* GL calls');
  assert.deepEqual(cur.state.stencilMask, 0xff);
  assert.equal(cur.state.stencilFunc.func, 0x0207, 'STENCIL_FUNC stays ALWAYS');
  assert.ok(!cur.state.enabledCaps.includes(0x0b90), 'STENCIL_TEST stays disabled');

  assert.deepStrictEqual(cur.perInstanceWords, base.perInstanceWords, 'per-instance attribute words and order identical to baseline');
  assert.deepStrictEqual(cur.perInstanceWords, expectedWordsFor(fx.instances, 0, 12), 'drawn words equal source instance stream in exact order');
  assert.deepStrictEqual(cur.uniformTrace, base.uniformTrace, 'uniform calls and float args identical to baseline');
  assert.deepStrictEqual(cur.state.uniforms, base.state.uniforms, 'final uniform values identical');
  assert.deepStrictEqual(cur.state.textureUnits, base.state.textureUnits, 'texture unit bindings identical');
  assert.deepStrictEqual(cur.state.clipTableTextures, base.state.clipTableTextures, 'uClipTable GPU texture uploads identical');

  assert.equal(cur.batches[0].summary.clippedInstances, 6, 'all 6 CLIP_PATH instances counted');
  assert.equal(cur.batches[0].summary.clippedInstances, base.batches[0].summary.clippedInstances);
  assert.equal(cur.batches[0].summary.clipChanges, base.batches[0].summary.clipChanges);
  assert.equal(cur.batches[0].summary.instanceCount, base.batches[0].summary.instanceCount);
  assert.equal(cur.batches[0].frameProgramIsBuiltin, true);
  assert.equal(cur.batches[0].vaoBound, true);
  assert.ok(cur.programs.every((id) => id === cur.rendererProgramId));

  const curPixels = renderReferencePixels(cur.perInstanceWords, fx.slotShape, 280, 100);
  const basePixels = renderReferencePixels(base.perInstanceWords, fx.slotShape, 280, 100);
  assert.deepStrictEqual(curPixels, basePixels, 'CPU-rasterized pixel grid from drawn instances matches baseline byte-for-byte');
  assert.ok(curPixels.some((v) => v > 0 && v < 255) || curPixels.some((v) => v === 255), 'pixel grid paints non-zero coverage');
  let paintedPixels = 0;
  for (let i = 3; i < curPixels.length; i += 4) if (curPixels[i] > 0) paintedPixels += 1;
  assert.ok(paintedPixels > 50, `pixel reference non-vacuous (${paintedPixels} covered pixels)`);

  const curGl = createMockGL2();
  const rInspect = createWebGL2Renderer({ gl: curGl, width: 800, height: 600, dpr: 1 });
  try {
    runPlan(rInspect, fx.plan);
    const draw = instancedRecords(curGl)[0];
    const paramsLoc = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').location;
    for (let i = 0; i < 12; i += 1) {
      const p = fetchInstancedAttribute(draw, paramsLoc, i);
      assert.equal(Math.round(p[3]) & CLIP, i % 2 === 1 ? CLIP : 0, `instance ${i} CLIP_PATH bit preserved in order`);
    }
  } finally {
    rInspect.dispose();
  }

  const directCur = executeScenario(createWebGL2Renderer, {
    plan: fx.plan,
    directCalls: [[0, 12, true, false]],
  });
  const directCurUnhinted = executeScenario(createWebGL2Renderer, {
    plan: fx.plan,
    directCalls: [[0, 12, undefined, false]],
  });
  assert.deepEqual(directCur.instancedSizes, [12]);
  assert.deepEqual(directCurUnhinted.instancedSizes, [12]);
  assert.deepStrictEqual(directCur.perInstanceWords, directCurUnhinted.perInstanceWords);
  assert.deepStrictEqual(directCur.batches.map((b) => b.summary || b), []);
  assert.deepStrictEqual(directCur.directResults[0].stats, directCurUnhinted.directResults[0].stats);
});

test('M1093 (b) non-builtin program / non-builtin shader / disabled flag: GL call sequence, stencil runs and stats deepStrictEqual baseline', async () => {
  const baseline = await loadBaselineRenderer();
  const fx = buildFixture();

  for (const mode of ['custom-ctor-program', 'custom-shader-source', 'disable-flag', 'per-batch-foreign-program']) {
    const cur = executeScenario(createWebGL2Renderer, { plan: fx.plan, mode });
    const base = executeScenario(baseline.createWebGL2Renderer, { plan: fx.plan, mode });
    assert.deepStrictEqual(cur.trace, base.trace, `${mode}: full GL call trace (method, args, results) byte-identical to baseline`);
    assert.deepStrictEqual(cur.draws, base.draws, `${mode}: all draw calls identical`);
    assert.deepStrictEqual(cur.perInstanceWords, base.perInstanceWords, `${mode}: drawn instance attribute words identical`);
    assert.deepStrictEqual(cur.batches, base.batches, `${mode}: stats identical`);
    assert.deepStrictEqual(cur.state.stencilFunc, base.state.stencilFunc, `${mode}: stencilFunc identical`);
    assert.deepStrictEqual(cur.state.stencilOp, base.state.stencilOp, `${mode}: stencilOp identical`);
    assert.deepStrictEqual(cur.state.stencilMask, base.state.stencilMask, `${mode}: stencilMask identical`);
    assert.ok(cur.hasStencilMaskDraws, `${mode}: stencil fallback still draws mask geometry`);
    assert.ok(cur.instancedSizes.length > 1, `${mode}: still splits into multiple runs`);
  }

  // Also verify calling _drawInstanceRange directly with an explicit foreign program on a builtin renderer.
  const curForeignArg = executeScenario(createWebGL2Renderer, {
    plan: fx.plan,
    directCalls: [[0, 12, undefined, true]],
  });
  const baseForeignArg = executeScenario(baseline.createWebGL2Renderer, {
    plan: fx.plan,
    directCalls: [[0, 12, undefined, true]],
  });
  assert.deepStrictEqual(curForeignArg.trace, baseForeignArg.trace, 'direct _drawInstanceRange with external program matches baseline GL trace byte-for-byte');
});

test('M1093 (c) all-clipped, all-unclipped, single-instance and empty-range boundaries match baseline behavior', async () => {
  const baseline = await loadBaselineRenderer();
  const fx = buildFixture();

  const slicePlan = (indices, extraBatches) => {
    const instances = new Float32Array(Math.max(1, indices.length) * INSTANCE_STRIDE_FLOATS);
    indices.forEach((src, dst) => {
      instances.set(fx.instances.subarray(src * INSTANCE_STRIDE_FLOATS, (src + 1) * INSTANCE_STRIDE_FLOATS), dst * INSTANCE_STRIDE_FLOATS);
    });
    return {
      instances,
      count: indices.length,
      clipTable: fx.clipTable,
      batchesInfo: extraBatches || [{ firstInstance: 0, count: indices.length }],
    };
  };

  const cases = [
    ['all-clipped', slicePlan([1, 3, 5, 7, 9, 11]), 'equal'],
    ['all-unclipped', slicePlan([0, 2, 4, 6, 8, 10]), 'equal'],
    ['single-clipped', slicePlan([5]), 'equal'],
    ['single-unclipped', slicePlan([4]), 'equal'],
    ['count=0 plan', { instances: new Float32Array(0), count: 0, clipTable: fx.clipTable, batchesInfo: [{ firstInstance: 0, count: 0 }] }, 'equal'],
    ['leading empty batch (unclipped range)', slicePlan([0, 2, 4, 6], [{ firstInstance: 0, count: 0 }, { firstInstance: 0, count: 4 }]), 'equal'],
  ];

  for (const [label, plan] of cases) {
    const cur = executeScenario(createWebGL2Renderer, { plan });
    const base = executeScenario(baseline.createWebGL2Renderer, { plan });
    assert.deepStrictEqual(cur.trace, base.trace, `${label}: GL trace matches baseline`);
    assert.deepStrictEqual(cur.draws, base.draws, `${label}: draws match baseline`);
    assert.deepStrictEqual(cur.batches, base.batches, `${label}: stats match baseline`);
    assert.deepStrictEqual(cur.perInstanceWords, base.perInstanceWords, `${label}: instance words match baseline`);
    if (label.startsWith('count=0')) assert.deepEqual(cur.instancedSizes, []);
    else assert.deepEqual(cur.instancedSizes, [plan.count], `${label}: 1 draw of count=${plan.count}`);
  }

  // Empty batch followed by an alternating CLIP_PATH batch: the empty batch emits no draw,
  // and the non-empty alternating batch merges to 1 draw with identical per-instance bytes.
  const mixedAfterEmpty = slicePlan([0, 1, 2, 3], [{ firstInstance: 0, count: 0 }, { firstInstance: 0, count: 4 }]);
  const curMixed = executeScenario(createWebGL2Renderer, { plan: mixedAfterEmpty });
  const baseMixed = executeScenario(baseline.createWebGL2Renderer, { plan: mixedAfterEmpty });
  assert.deepEqual(curMixed.instancedSizes, [4]);
  assert.deepEqual(baseMixed.instancedSizes, [1, 1, 1, 1]);
  assert.deepStrictEqual(curMixed.perInstanceWords, baseMixed.perInstanceWords);
  assert.equal(curMixed.batches[0].summary.clippedInstances, baseMixed.batches[0].summary.clippedInstances);
  assert.equal(curMixed.batches[0].summary.instanceCount, baseMixed.batches[0].summary.instanceCount);

  // Direct _drawInstanceRange boundary cases: n <= 0 early return and hasClipHint semantics.
  for (const [first, n, hint] of [[0, 0, undefined], [2, 0, true], [3, -1, false], [2, 4, true], [2, 4, undefined]]) {
    const plan = { instances: fx.instances, count: fx.count, clipTable: fx.clipTable };
    const cur = executeScenario(createWebGL2Renderer, { plan, directCalls: [[first, n, hint, false]] });
    const base = executeScenario(baseline.createWebGL2Renderer, { plan, directCalls: [[first, n, hint, false]] });
    if (n <= 0) {
      assert.deepStrictEqual(cur.draws, base.draws, `n=${n}: zero draws like baseline`);
      assert.deepEqual(cur.instancedSizes, []);
    } else if (hint === true) {
      assert.deepEqual(cur.instancedSizes, [n], `hasClipHint=true merges range of ${n} into 1 draw`);
      assert.deepStrictEqual(cur.perInstanceWords, base.perInstanceWords, 'per-instance words match baseline order');
      assert.equal(cur.directResults[0].stats.instanceCount, base.directResults[0].stats.instanceCount);
      assert.equal(cur.directResults[0].stats.clippedInstances, base.directResults[0].stats.clippedInstances);
    }
  }
});

test('M1093 clip contract: negative slot on CLIP_PATH instance still fails closed with RenderContractError on builtin path', () => {
  const data = new Float32Array(3 * INSTANCE_STRIDE_FLOATS);
  const cb = new ClipShapeTableBuilder();
  writeRenderInstance(data, 0, boxSpec({ resolvedClipPath: polygonClip(0, 0) }), undefined, cb);
  writeRenderInstance(data, 1, boxSpec(), undefined, cb);
  writeRenderInstance(data, 2, boxSpec({ resolvedClipPath: polygonClip(50, 50) }), undefined, cb);
  data[2 * INSTANCE_STRIDE_FLOATS + PARAMS_OFFSET + 3] = Math.round(data[2 * INSTANCE_STRIDE_FLOATS + PARAMS_OFFSET + 3]) | CLIP;
  data[2 * INSTANCE_STRIDE_FLOATS + PARAMS_OFFSET + 2] = -1;
  const plan = { instances: data, count: 3, clipTable: cb.build(), batchesInfo: [{ firstInstance: 0, count: 3 }] };

  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  try {
    r.beginFrame({ clear: false });
    assert.throws(
      () => r.drawPlan(plan),
      (err) => err instanceof RenderContractError
        && err.errors.some((e) => e.field === 'clip-path' && /no clip table slot/.test(e.reason) && String(e.valueSummary).includes('-1')),
    );
    assert.equal(instancedRecords(gl).length, 0, 'fail-closed validation happens before any partial draw of the range');
    try { r.endFrame(); } catch { /* aborted frame */ }
  } finally {
    r.dispose();
  }
});

test('M1093 (d) non-vacuity mutation negatives: run-splitting mutant and unconditional-merge mutant both fail verifier', async () => {
  const currentSource = readFileSync(path.join(RENDERER_DIR, 'renderer.mjs'), 'utf8');
  const fx = buildFixture();

  const verify = (mod) => {
    const builtin = executeScenario(mod.createWebGL2Renderer, { plan: fx.plan });
    assert.deepEqual(builtin.instancedSizes, [12], 'builtin path emits 1 instanced draw of 12');
    assert.equal(builtin.batches[0].summary.drawCalls, 1);
    assert.equal(builtin.batches[0].summary.clippedInstances, 6);
    assert.deepStrictEqual(builtin.perInstanceWords, expectedWordsFor(fx.instances, 0, 12), 'draw order/bytes preserved');

    const foreign = executeScenario(mod.createWebGL2Renderer, { plan: fx.plan, mode: 'custom-ctor-program' });
    assert.ok(foreign.batches[0].summary.drawCalls > 1, 'foreign program keeps multi-run stencil path');
    assert.ok(foreign.hasStencilMaskDraws, 'foreign program emits stencil masks');
  };

  verify({ createWebGL2Renderer });

  // Mutant 1: re-introduce jClipped !== clipped splitting inside the shaderOnlyClip fast path
  // (draws runs of same clipped flag instead of whole range).
  const splitMutant = await loadMutant(currentSource, 'shaderOnlyClip-split-runs', (body) => {
    const startMarker = '    if (shaderOnlyClip) {\n';
    const endMarker = '    const stack = this._ensureStencilClipStack();';
    const s = body.indexOf(startMarker);
    const e = body.indexOf(endMarker);
    assert.ok(s >= 0 && e > s, 'mutation anchors exist in _drawInstanceRange');
    const replacement = [
      '    if (shaderOnlyClip) {',
      '      for (let i = 0; i < n;) {',
      '        const clipped = (Math.round(uploadData[(first + i) * stride + PARAMS_OFFSET + 3]) & INSTANCE_FLAGS.CLIP_PATH) !== 0;',
      '        let j = i + 1;',
      '        while (j < n) {',
      '          const c2 = (Math.round(uploadData[(first + j) * stride + PARAMS_OFFSET + 3]) & INSTANCE_FLAGS.CLIP_PATH) !== 0;',
      '          if (c2 !== clipped) break;',
      '          j += 1;',
      '        }',
      '        this._useProgramTracked(program);',
      '        this._trackInstanceClips(uploadData, first + i, j - i, true);',
      '        this._bindInstanceAttribOffsets(first + i);',
      '        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, j - i);',
      '        this._recordDrawCall();',
      '        this._stats.instanceCount += j - i;',
      '        i = j;',
      '      }',
      '      return;',
      '    }',
      '',
    ].join('\n');
    return body.slice(0, s) + replacement + body.slice(e);
  });
  assert.throws(() => verify(splitMutant), (err) => err instanceof assert.AssertionError, 'splitting mutant fails 1-draw verifier');

  // Mutant 2: merge foreign/stencil programs too (shaderOnlyClip forced true).
  const mergeAllMutant = await loadMutant(currentSource, 'merge-all-programs', (body) => body.replace(
    'const shaderOnlyClip = Boolean(this._builtinShaderClipActive && program === this.program);',
    'const shaderOnlyClip = Boolean(n >= 0);',
  ));
  assert.throws(() => verify(mergeAllMutant), (err) => err instanceof assert.AssertionError, 'merge-all mutant fails non-builtin invariant verifier');
});
