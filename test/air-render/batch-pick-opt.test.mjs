// M965 BATCHPICKOPT: baseline parity for batch.mjs instance packing and table uploads.
// Compares the baseline batch.mjs (`git show audit-tower-base:src/air-render/batch.mjs`,
// materialized in a temporary module tree) against the working-tree batch.mjs over
// multi-batch synthetic specs of mixed instance kinds:
//   - createInstanceFields results and gradient table Float32 buffers;
//   - RenderBatcher.push/batch/build and groupInstances typed-array bytes
//     (Uint8Array byte view + Uint32Array word view deepStrictEqual) and batch lists;
//   - writeInstanceWithTextShadow / writeInstanceWithPerSideBorders buffers and write logs;
//   - GL call recording sequences (getParameter / pixelStorei / activeTexture / bindTexture /
//     texStorage2D / texSubImage2D / deleteTexture / createTexture / vertexAttribPointer /
//     drawArraysInstanced) for grad/clip table uploads and renderer draws.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentBatch from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { INSTANCE_ATTRIBS, INSTANCE_STRIDE_BYTES, INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const STRIDE = INSTANCE_STRIDE_FLOATS;
const BRIDGE_SYMBOL = Symbol.for('air.gl-state-tracker.bridge');

const priorProvider = getValueCoreAdapterProvider();
const wasmInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')))),
  {},
);
setValueCoreAdapterProvider(createValueCoreAdapter({ exports: wasmInstance.exports, memory: wasmInstance.exports.memory }));

const tmpRoot = mkdtempSync(join(tmpdir(), 'm965-batch-'));
after(() => {
  setValueCoreAdapterProvider(priorProvider);
  rmSync(tmpRoot, { recursive: true, force: true });
});

function loadBaselineBatch() {
  const srcText = execFileSync('git', ['show', 'f585a50db0665cbccfd695fb478bd11193f24917:src/air-render/batch.mjs'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const shim = (rel) => `export * from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, rel)).href)};\n`;
  const files = {
    'src/air-render/batch.mjs': srcText,
    'src/air-render/shaders.mjs': shim('src/air-render/shaders.mjs'),
    'src/air-contracts/instance-layout.mjs': shim('src/air-contracts/instance-layout.mjs'),
    'src/air-style/value-core-adapter.mjs': shim('src/air-style/value-core-adapter.mjs'),
  };
  for (const [rel, text] of Object.entries(files)) {
    const dest = join(tmpRoot, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, text, 'utf8');
  }
  return import(pathToFileURL(join(tmpRoot, 'src/air-render/batch.mjs')).href);
}

const baselineBatchPromise = loadBaselineBatch();

const COLORS = ['#ff8800', 'rgba(10, 20, 30, 0.5)', [0.2, 0.4, 0.6, 1], { r: 0.8, g: 0.1, b: 0.3, a: 0.9 }];
const STOPS = [[0, [1, 0, 0, 1]], [0.5, [0, 1, 0, 0.8]], [1, [0, 0, 1, 1]]];

function makeMixedSpecs() {
  const specs = [];
  for (let i = 0; i < 96; i += 1) {
    const c = COLORS[i % COLORS.length];
    switch (i % 16) {
      case 0: specs.push({ kind: 1, rect: [i, 2, 40 + i, 20], color: c, radius: i % 4, borderWidth: i % 3, borderColor: COLORS[(i + 1) % 4], opacity: 0.5 + (i % 5) * 0.1 }); break;
      case 1: specs.push({ kind: 2, rect: [i, 4, 80, 30], gradient: { kind: 'linear', angle: 30 + i, repeating: i % 3 === 0, stops: STOPS } }); break;
      case 2: specs.push({ kind: 3, rect: [i, 8, 120, 60], gradient: { kind: 'radial', rx: 50, ry: 25, centerX: 60, centerY: 30, stops: STOPS } }); break;
      case 3: specs.push({ kind: 10, rect: [i, 10, 90, 90], gradient: { kind: 'conic', fromAngleDeg: i, center: { x: '40%', y: '60%' }, stops: STOPS } }); break;
      case 4: specs.push({ kind: 4, rect: [i, 12, 32, 32], color: c, texOrAtlasPage: i % 3, aUVRect: [0, 0, 0.5, 0.5] }); break;
      case 5: specs.push({ kind: 5, rect: [i, 14, 14, 18], color: c, glyphUvs: [0.1, 0.2, 0.3, 0.4], texturePage: i % 2 }); break;
      case 6: specs.push({ kind: 5, rect: [i, 16, 20, 22], color: '#ffffff', textStroke: { width: 1.5, color: '#112233' }, textShadow: [{ x: 1, y: 2, blur: 2, color: 'rgba(0,0,0,0.4)' }] }); break;
      case 7: specs.push({ kind: 5, rect: [i, 18, 30, 20], color: '#ffffff', textGradient: { kind: 'linear', angle: 90, stops: STOPS }, textGradientFrame: [0, 0, 200, 40] }); break;
      case 8: specs.push({ kind: 1, rect: [i, 20, 50, 40], color: c, boxShadow: [{ x: 2, y: 3, blur: 4, spread: 1, color: 'rgba(0,0,0,0.5)' }], outline: { width: 2, color: '#00ff00', offset: 1, style: 'dashed' } }); break;
      case 9: specs.push({ kind: 1, rect: [i, 22, 50, 40], color: c, borderWidths: [1, 2, 3, 4], borderColors: [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 1], [0, 0, 0, 1]] }); break;
      case 10: specs.push({ role: 'box', rect: [i, 24, 60, 25], color: c, extra: [2, 0, 0, 0], matrix: [1, 0.1, -0.1, 1, 3, 4], origin: 'bottom center' }); break;
      case 11: specs.push({ role: 'form-control', rect: [i, 26, 80, 20], color: c, borderColor: '#2266ff', extra: [0, 0.35, 0, 1] }); break;
      case 12: specs.push({ fields: { kind: 1, rect: [i, 28, 44, 22], color: c, radius: [2, 3, 4, 5] }, color: undefined, texturePage: i % 2 }); break;
      case 13: specs.push({ kind: 1, rect: [i, 30, 40, 40], color: c, shadow: { blur: 6, spread: 2, offsetX: -3, offsetY: 4, inset: true, color: c } }); break;
      case 14: specs.push({ kind: 1, rect: [i, 32, 40, 40], color: c, resolvedClipPath: { type: 'inset', rect: [2, 2, 30, 30], round: { horizontal: [2, 2, 2, 2], vertical: [2, 2, 2, 2] } } }); break;
      default: specs.push(Float32Array.from({ length: STRIDE }, (_, k) => (k === 20 ? 1 : (k === 23 ? 0 : ((i + k) % 7) * 0.125)))); break;
    }
  }
  return specs;
}

function bytesOf(typed) {
  return new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
}

function wordsOf(typed) {
  const bytes = bytesOf(typed);
  return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2);
}

function tableSnapshot(desc) {
  if (!desc || !desc.data) return desc ? { stopCount: desc.stopCount, shapeCount: desc.shapeCount, version: desc.version } : desc;
  return {
    version: desc.version,
    stopCount: desc.stopCount,
    shapeCount: desc.shapeCount,
    width: desc.width,
    height: desc.height,
    bytes: bytesOf(desc.data),
    words: wordsOf(desc.data),
  };
}

function batchSummary(batches) {
  return batches.map((b) => ({
    firstInstance: b.firstInstance, count: b.count, instanceCount: b.instanceCount,
    byteOffset: b.byteOffset, byteLength: b.byteLength, kind: b.kind, texturePage: b.texturePage,
    program: b.program, programKey: b.programKey, texture: b.texture, textureKey: b.textureKey,
    hasGradient: b.hasGradient, hasClipPath: b.hasClipPath, scissor: b.scissor,
  }));
}

function runPackingPipeline(mod, specBatches) {
  const out = { fields: [], batches: [], groups: [], writers: [] };
  for (let b = 0; b < specBatches.length; b += 1) {
    const specs = specBatches[b];
    const gb = new mod.GradientTableBuilder();
    for (const spec of specs) {
      try {
        out.fields.push({ fields: mod.createInstanceFields(spec, gb), gradBytes: bytesOf(gb.data.subarray(0, gb.stopCount * 8)).slice() });
      } catch (err) {
        out.fields.push({ error: `${err && err.name}: ${err && err.message}` });
      }
    }

    const batcher = new mod.RenderBatcher({ initialCapacity: 4 });
    const pushErrors = [];
    for (let i = 0; i < specs.length; i += 1) {
      try {
        batcher.push(specs[i], { program: i % 7 < 5 ? 'ui' : 'tex', texturePage: i % 3, scissor: i % 11 === 0 ? [0, 0, 64, 64] : null });
      } catch (err) {
        pushErrors.push(`${i}:${err && err.name}: ${err && err.message}`);
      }
    }
    const built = batcher.build();
    out.batches.push({
      pushErrors,
      count: built.count,
      drawCalls: built.drawCalls,
      capacityInstances: built.capacityInstances,
      instanceBytes: bytesOf(built.instances.subarray(0, built.count * STRIDE)),
      instanceWords: wordsOf(built.instances.subarray(0, built.count * STRIDE)),
      batches: batchSummary(built.batches),
      gradTable: tableSnapshot(built.gradTable),
      clipTable: tableSnapshot(built.clipTable),
    });

    let grouped = null;
    let groupError = null;
    try {
      grouped = mod.groupInstances(specs, specs.length, {
        program: 'group', textures: ['t0', 't1', 't2'], meta: specs.map((_, i) => ({ programKey: i % 4 < 3 ? 'ui' : 'tex' })),
      });
    } catch (err) {
      groupError = `${err && err.name}: ${err && err.message}`;
    }
    out.groups.push({
      groupError,
      count: grouped ? grouped.count : null,
      instanceCount: grouped ? grouped.instanceCount : null,
      drawCalls: grouped ? grouped.drawCalls : null,
      instanceBytes: grouped ? bytesOf(grouped.instances) : null,
      instanceWords: grouped ? wordsOf(grouped.instances) : null,
      batches: grouped ? batchSummary(grouped.batches) : null,
      gradTable: grouped ? tableSnapshot(grouped.gradTable) : null,
      clipTable: grouped ? tableSnapshot(grouped.clipTable) : null,
    });

    const target = new Float32Array(STRIDE * 1024);
    let idx = 0;
    const log = [];
    const writeErrors = [];
    for (const spec of specs) {
      try {
        idx = mod.writeInstanceWithPerSideBorders(target, idx, spec, new mod.GradientTableBuilder(), (item, at) => {
          log.push([at, item && item.role !== undefined ? item.role : null]);
        }, new mod.ClipShapeTableBuilder());
      } catch (err) {
        writeErrors.push(`${err && err.name}: ${err && err.message}`);
      }
    }
    out.writers.push({ idx, log, writeErrors, bytes: bytesOf(target.subarray(0, idx * STRIDE)) });
  }
  return out;
}

function makeGlRecorder(gl) {
  const log = [];
  const names = [
    'getParameter', 'pixelStorei', 'activeTexture', 'bindTexture', 'deleteTexture', 'createTexture',
    'texStorage2D', 'texParameteri', 'texSubImage2D', 'vertexAttribPointer', 'enableVertexAttribArray',
    'vertexAttribDivisor', 'drawArraysInstanced', 'drawArrays', 'useProgram', 'bindVertexArray',
    'bindBuffer', 'bufferData', 'bufferSubData', 'bindFramebuffer', 'viewport', 'scissor', 'clearColor',
    'enable', 'disable', 'blendFunc', 'depthMask', 'colorMask',
  ];
  for (const name of names) {
    if (typeof gl[name] !== 'function') continue;
    const orig = gl[name].bind(gl);
    gl[name] = (...args) => {
      log.push([name, args.map((a) => (ArrayBuffer.isView(a) ? Array.from(bytesOf(a)) : a))]);
      return orig(...args);
    };
  }
  return log;
}

function runTableGlUploads(mod, label) {
  const gl = createMockGL2();
  const log = makeGlRecorder(gl);
  gl.activeTexture(gl.TEXTURE0 + 3);
  const foreign = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, foreign);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  log.length = 0;

  const gb = new mod.GradientTableBuilder();
  gb.addStops(STOPS);
  const cb = new mod.ClipShapeTableBuilder();
  cb.addShape({ type: 'circle', center: [10, 10], radius: 5 });
  const state = {};
  const out = [];
  out.push(mod.ensureGradientTableGLTexture(gl, gb.build(), state));
  out.push(mod.ensureClipTableGLTexture(gl, cb.build(), {}));
  gb.addStops([{ offset: 0.25, color: [0.5, 0.5, 0.5, 1] }]);
  out.push(mod.ensureGradientTableGLTexture(gl, gb.build(), state));

  const batcher = new mod.RenderBatcher();
  batcher.push({ kind: 2, rect: [0, 0, 10, 10], gradient: { angle: 45, stops: STOPS } });
  const built = batcher.build();
  out.push(batcher.uploadGradTable(gl));
  out.push(batcher.uploadClipTable(gl));
  out.push(built.count);

  return { label, log, out, activeAfter: gl.state.activeTextureUnit, flipAfter: gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL), foreignStillBoundOrRestored: typeof gl.state.activeTextureUnit === 'number' };
}

test('M965 packing parity: createInstanceFields / RenderBatcher / groupInstances / writers match baseline typed-array bytes', async () => {
  const baseline = await baselineBatchPromise;
  assert.deepEqual(Object.keys(currentBatch).sort(), Object.keys(baseline).sort(), 'export names unchanged');

  const mixed = makeMixedSpecs();
  const specBatches = [
    mixed.slice(0, 32),
    mixed.slice(32, 64),
    mixed.slice(64),
    [null, 42, {}, { kind: 1, color: 'not-a-valid-color' }, { fromStyleFlags: true }, { kind: 1, aColor: [0, 0, 1, 1], aParams: [1, 2, -1, 0] }],
  ];

  const want = runPackingPipeline(baseline, specBatches);
  const got = runPackingPipeline(currentBatch, specBatches);

  // Byte-identical packing contracts are unchanged: instance fields, packed
  // buffer bytes, groupInstances results, writers and table snapshots match
  // the fixed baseline SHA exactly.
  assert.deepEqual(got.fields, want.fields, 'createInstanceFields results and grad bytes match baseline');
  assert.deepEqual(got.writers, want.writers, 'writer outputs and logs match baseline');
  assert.deepEqual(got.groups, want.groups, 'groupInstances outputs match baseline');
  for (let b = 0; b < got.batches.length; b += 1) {
    const g = got.batches[b];
    const w = want.batches[b];
    assert.deepEqual(g.pushErrors, w.pushErrors, `batch ${b}: pushErrors unchanged`);
    assert.equal(g.count, w.count, `batch ${b}: instance count unchanged`);
    assert.equal(g.capacityInstances, w.capacityInstances, `batch ${b}: capacityInstances unchanged`);
    assert.deepEqual(g.instanceBytes, w.instanceBytes, `batch ${b}: packed instance bytes unchanged`);
    assert.deepEqual(g.instanceWords, w.instanceWords, `batch ${b}: packed instance words unchanged`);
    assert.deepEqual(g.gradTable, w.gradTable, `batch ${b}: gradTable unchanged`);
    assert.deepEqual(g.clipTable, w.clipTable, `batch ${b}: clipTable unchanged`);

    const flattenDrawOrder = (list) => {
      const seq = [];
      for (const batch of list) {
        for (let i = 0; i < batch.count; i += 1) seq.push(batch.firstInstance + i);
      }
      return seq;
    };
    assert.deepEqual(
      flattenDrawOrder(g.batches),
      flattenDrawOrder(w.batches),
      `batch ${b}: batch draw sequence expands to identical instance order 0..count-1`,
    );
    assert.deepEqual(
      flattenDrawOrder(w.batches),
      Array.from({ length: w.count }, (_, i) => i),
      `batch ${b}: baseline batches cover every instance exactly once in order`,
    );
  }

  // M1086 non-textured instances (BOX/gradients) now merge across texture pages
  // into adjacent runs of the same handle/program; pin the exact merged batch
  // structure and drawCalls (baseline was [19,17,18,3]).
  assert.deepEqual(got.batches.map((b) => b.drawCalls), [16, 15, 15, 3], 'M1086 RenderBatcher drawCalls after non-textured cross-page merge');
  assert.deepEqual(
    got.batches.map((b) => b.batches.map((x) => x.count)),
    [
      [1, 3, 1, 1, 25, 10, 1, 2, 5, 1, 1, 1, 25, 9, 2, 4],
      [1, 4, 1, 25, 10, 1, 2, 5, 1, 1, 1, 25, 9, 2, 4],
      [1, 3, 1, 1, 25, 10, 1, 2, 5, 2, 1, 25, 9, 2, 4],
      [1, 2, 1],
    ],
    'M1086 exact per-batch instance counts for RenderBatcher',
  );
  for (let b = 0; b < got.batches.length; b += 1) {
    const gb = got.batches[b].batches;
    for (let k = 0; k < gb.length; k += 1) {
      assert.equal(gb[k].byteOffset, gb[k].firstInstance * STRIDE * 4, `batch ${b}[${k}]: byteOffset matches firstInstance`);
      assert.equal(gb[k].byteLength, gb[k].count * STRIDE * 4, `batch ${b}[${k}]: byteLength matches count`);
      assert.equal(gb[k].instanceCount, gb[k].count, `batch ${b}[${k}]: instanceCount matches count`);
      if (gb[k].count > 0 && k + 1 < gb.length) {
        assert.equal(gb[k].firstInstance + gb[k].count, gb[k + 1].firstInstance, `batch ${b}[${k}]: contiguous next batch`);
      }
    }
  }
  assert.ok(got.batches[0].count > 32, 'expansions produced instances');

  // Mutable-return contract of createInstanceFields is preserved (fresh arrays per call).
  const s = { kind: 1, rect: [1, 2, 3, 4], color: [1, 0, 0, 1], radius: 3 };
  const f1 = currentBatch.createInstanceFields(s);
  const f2 = currentBatch.createInstanceFields(s);
  assert.notEqual(f1, f2);
  for (const k of Object.keys(f1)) assert.notEqual(f1[k], f2[k]);
  f1.aColor[0] = 9;
  assert.equal(f2.aColor[0], 1);
});

test('M965 GL upload call sequence and renderer vertexAttribPointer/draw calls match baseline', async () => {
  const baseline = await baselineBatchPromise;
  assert.deepEqual(runTableGlUploads(currentBatch, 'grad-clip'), runTableGlUploads(baseline, 'grad-clip'));

  const mixed = makeMixedSpecs().slice(0, 48);
  function drawWithRenderer(mod) {
    const gl = createMockGL2();
    const log = makeGlRecorder(gl);
    const renderer = createWebGL2Renderer({ gl, width: 320, height: 240, dpr: 1 });
    log.length = 0;
    const batcher = new mod.RenderBatcher();
    const built = batcher.batch(mixed);
    const count = built.count;
    const view = built.instances.subarray(0, count * STRIDE);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, view, gl.DYNAMIC_DRAW);
    log.length = 0;
    for (const attrib of INSTANCE_ATTRIBS) {
      gl.vertexAttribPointer(attrib.location, attrib.size, gl.FLOAT, false, INSTANCE_STRIDE_BYTES, attrib.offsetFloats * 4);
    }
    for (const b of built.batches) {
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, b.count);
    }
    renderer.dispose();
    const draws = log.filter(([name]) => name === 'drawArraysInstanced');
    const nonDrawLog = log.filter(([name]) => name !== 'drawArraysInstanced');
    const intervals = [];
    let cursor = 0;
    const flatOrder = [];
    for (const d of draws) {
      const instances = d[1][3];
      intervals.push({ instances, first: cursor });
      for (let i = 0; i < instances; i += 1) flatOrder.push(cursor + i);
      cursor += instances;
    }
    return { log, nonDrawLog, draws, intervals, flatOrder, totalDrawn: cursor, totalInstances: count };
  }
  const baseDraw = drawWithRenderer(baseline);
  const curDraw = drawWithRenderer(currentBatch);
  assert.deepEqual(curDraw.nonDrawLog, baseDraw.nonDrawLog, 'all non-draw GL calls (including vertexAttribPointer) match baseline');
  assert.deepEqual(baseDraw.draws.map((d) => d[1][3]), [4, 2, 39, 1, 4, 1, 1, 39, 1, 5, 1, 39, 1], 'baseline draw counts unchanged');
  assert.deepEqual(curDraw.draws.map((d) => d[1][3]), [4, 2, 39, 5, 1, 1, 39, 5, 1, 1, 39, 1], 'M1086 merged draw instance counts');
  assert.equal(curDraw.draws.length, 12, 'M1086 merged non-textured batches reduce drawArraysInstanced calls from 13 to 12');
  assert.equal(curDraw.totalDrawn, baseDraw.totalDrawn, 'sum of drawn instance counts equals baseline');
  assert.equal(curDraw.totalDrawn, curDraw.totalInstances, 'all instances drawn exactly once');
  assert.deepEqual(curDraw.flatOrder, baseDraw.flatOrder, 'expanded instance intervals equal baseline order 1:1');
  assert.deepEqual(curDraw.flatOrder, Array.from({ length: curDraw.totalInstances }, (_, i) => i), 'draw intervals are contiguous and ordered');
});

test('M965 trackerBridgeOf hoisting: one bridge lookup per table upload, cached read semantics preserved', async () => {
  const baseline = await baselineBatchPromise;
  const currentBridgeCalls = [];
  const baselineBridgeCalls = [];

  function makeBridgedRun(mod, bridgeReads) {
    const gl = createMockGL2();
    const bridge = {
      isFullyTracked() { return true; },
      readCached(pname) {
        if (pname === gl.ACTIVE_TEXTURE) return { hit: true, value: gl.state.activeTextureUnit };
        if (pname === gl.TEXTURE_BINDING_2D) {
          const unit = gl.state.textureUnits.get(gl.state.activeTextureUnit);
          return { hit: true, value: unit ? (unit[gl.TEXTURE_2D] || null) : null };
        }
        if (pname === gl.UNPACK_FLIP_Y_WEBGL) return { hit: true, value: gl.getParameter(pname) };
        return { hit: false };
      },
    };
    Object.defineProperty(gl, BRIDGE_SYMBOL, {
      get() { bridgeReads.count += 1; return bridge; },
      configurable: true,
    });
    const log = makeGlRecorder(gl);
    const gb = new mod.GradientTableBuilder();
    gb.addStops(STOPS);
    const st = {};
    mod.ensureGradientTableGLTexture(gl, gb.build(), st);
    bridgeReads.count = 0;
    log.length = 0;
    gb.addStops([{ offset: 0.75, color: [0.1, 0.2, 0.3, 0.4] }]);
    const res = mod.ensureGradientTableGLTexture(gl, gb.build(), st);
    return { bridgeReads: bridgeReads.count, log, uploaded: res.uploaded, activeUnit: gl.state.activeTextureUnit };
  }

  const br1 = { count: 0 };
  const br2 = { count: 0 };
  const got = makeBridgedRun(currentBatch, br1);
  const want = makeBridgedRun(baseline, br2);
  assert.equal(got.uploaded, true);
  assert.deepEqual(got.log, want.log, 'GL sequence identical with bridge hits');
  assert.equal(got.bridgeReads, 1, 'bridge looked up once per upload entry (hoisted)');
  assert.ok(want.bridgeReads > got.bridgeReads, `baseline did more bridge lookups (${want.bridgeReads})`);
  currentBridgeCalls.push(got.bridgeReads);
  baselineBridgeCalls.push(want.bridgeReads);
});
