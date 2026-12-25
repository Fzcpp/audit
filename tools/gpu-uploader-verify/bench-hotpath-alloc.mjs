#!/usr/bin/env node
// Heap allocation benchmark for createInstanceBufferUploader steady-state hot path.
//
// Method (avoids common pitfalls of heapUsed sampling):
//  - Re-execs itself with --expose-gc --max-semi-space-size=32 so batches fit well inside
//    the young-generation nursery without scavenge.
//  - Uses a non-recording GL stub with a fixed escape-sink ring so Uint8Array views passed
//    to bufferSubData escape (modeling native WebGL2 C++ bindings, preventing V8 scalar
//    replacement from deleting views that would allocate against real gl).
//  - Warms up 50,000 frames (JIT tiering settles) and runs one initial global.gc() only.
//    Subsequent batches never call global.gc() (which triggers code flushing and ~2.9MB
//    of JIT recompilation allocations per batch, swamping object allocation signal).
//  - A batch is accepted only when PerformanceObserver reports 0 GC entries during the
//    batch (observer drained via setTimeout(0) before and after) and heapUsed grew.
//
// Usage:
//   node tools/gpu-uploader-verify/bench-hotpath-alloc.mjs --baseline-ref HEAD \
//     --out reports/gpu-uploader/heap-alloc-bench.json

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { PerformanceObserver } from 'node:perf_hooks';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_ROOT = path.resolve(HERE, '..', '..');

function takeValue(argv, i, flag) {
  const value = argv[i + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parsePositiveIntArg(raw, flag) {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${flag}: expected a positive integer, got ${raw}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${flag}: expected a positive integer, got ${raw}`);
  }
  return value;
}

export function parseArgs(argv) {
  const opts = { baselineRef: null, out: null, batches: 30, batchFrames: 500 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--baseline-ref') { opts.baselineRef = takeValue(argv, i, a); i += 1; }
    else if (a.startsWith('--baseline-ref=')) opts.baselineRef = a.slice('--baseline-ref='.length);
    else if (a === '--out') { opts.out = takeValue(argv, i, a); i += 1; }
    else if (a.startsWith('--out=')) opts.out = a.slice('--out='.length);
    else if (a === '--batches') { opts.batches = parsePositiveIntArg(takeValue(argv, i, a), a); i += 1; }
    else if (a.startsWith('--batches=')) opts.batches = parsePositiveIntArg(a.slice('--batches='.length), '--batches');
    else if (a === '--batch-frames') { opts.batchFrames = parsePositiveIntArg(takeValue(argv, i, a), a); i += 1; }
    else if (a.startsWith('--batch-frames=')) opts.batchFrames = parsePositiveIntArg(a.slice('--batch-frames='.length), '--batch-frames');
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (opts.out !== null && opts.out.trim() === '') {
    throw new Error('--out requires a non-empty path');
  }
  if (opts.baselineRef !== null && opts.baselineRef.trim() === '') {
    throw new Error('--baseline-ref requires a non-empty ref');
  }
  return opts;
}

function makeNonRecordingGL() {
  let curArray = null;
  let curElement = null;
  const escapeSink = new Array(64).fill(null);
  let sinkIdx = 0;
  return {
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    DYNAMIC_DRAW: 0x88E8,
    STATIC_DRAW: 0x88E4,
    createBuffer() {
      return { bytes: new Uint8Array(0) };
    },
    bindBuffer(target, buf) {
      if (target === 0x8893) curElement = buf;
      else curArray = buf;
    },
    bufferData(target, dataOrSize) {
      const buf = target === 0x8893 ? curElement : curArray;
      if (!buf) return;
      if (typeof dataOrSize === 'number') {
        buf.bytes = new Uint8Array(dataOrSize);
      } else {
        buf.bytes = new Uint8Array(dataOrSize.buffer, dataOrSize.byteOffset, dataOrSize.byteLength).slice();
      }
    },
    bufferSubData(target, dstByteOffset, data) {
      const buf = target === 0x8893 ? curElement : curArray;
      if (!buf) return;
      escapeSink[sinkIdx++ & 63] = data;
      buf.bytes.set(data, dstByteOffset);
    },
    getBufferSubData(target, srcByteOffset, dst) {
      const buf = target === 0x8893 ? curElement : curArray;
      if (!buf) return;
      dst.set(buf.bytes.subarray(srcByteOffset, srcByteOffset + dst.byteLength));
    },
  };
}

async function loadBaselineFromGit(ref) {
  const rel = 'audit/src/gpu-uploader/buffer-uploader.mjs';
  let src = execFileSync('git', ['show', `${ref}:${rel}`], {
    cwd: path.resolve(AUDIT_ROOT, '..'),
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  src = src.replace(/\r\n?/g, '\n');
  const orderIbUrl = pathToFileURL(path.join(AUDIT_ROOT, 'src/render-plan/order-ib.mjs')).href;
  const stateCacheUrl = pathToFileURL(path.join(AUDIT_ROOT, 'src/gpu-uploader/state-cache.mjs')).href;
  src = src.replaceAll('../render-plan/order-ib.mjs', orderIbUrl).replaceAll('./state-cache.mjs', stateCacheUrl);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-uploader-bench-base-'));
  const tmpFile = path.join(tmpDir, 'baseline-buffer-uploader.mjs');
  fs.writeFileSync(tmpFile, src, 'utf8');
  try {
    const mod = await import(pathToFileURL(tmpFile).href);
    return {
      createInstanceBufferUploader: mod.createInstanceBufferUploader,
      cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
    };
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

const sleep0 = () => new Promise((resolve) => setTimeout(resolve, 0));

async function measureScenario(createFn, scenario, batches, batchFrames) {
  const N = 10000;
  const STRIDE = 64;
  const gl = makeNonRecordingGL();
  const uploader = createFn(gl, { capacityInstances: N, strideBytes: STRIDE, mergeGapBytes: 64 });
  const f32 = new Float32Array(4);
  const u8 = new Uint8Array(16);
  const dirtyList = new Array(20);
  for (let k = 0; k < 20; k += 1) dirtyList[k] = [0, 0];

  function runFrame(f) {
    if (scenario === 'writeInstance-f32') {
      for (let k = 0; k < 20; k += 1) {
        const slot = (f * 131 + k * 499) % N;
        f32[0] = f + k + 0.25;
        f32[1] = f - k - 1.5;
        uploader.writeInstance(slot, f32, 16, 16);
      }
    } else if (scenario === 'writeBytes-u8') {
      for (let k = 0; k < 20; k += 1) {
        const slot = (f * 131 + k * 499) % N;
        u8[0] = (f + k) & 0xff;
        uploader.writeBytes(slot * STRIDE + 16, u8, 16);
      }
    } else if (scenario === 'markDirtyRanges-direct-staging') {
      for (let k = 0; k < 20; k += 1) {
        const slot = (f * 131 + k * 499) % N;
        const byteStart = slot * STRIDE + 16;
        uploader.staging[byteStart] = (f + k) & 0xff;
        dirtyList[k][0] = byteStart;
        dirtyList[k][1] = byteStart + 16;
      }
      uploader.markDirtyRanges(dirtyList);
    } else {
      throw new Error(`Unknown scenario ${scenario}`);
    }
    uploader.flushUploads();
  }

  let gcEvents = 0;
  const obs = new PerformanceObserver((list) => {
    gcEvents += list.getEntries().length;
  });
  obs.observe({ entryTypes: ['gc'] });

  for (let f = 0; f < 50000; f += 1) runFrame(f);
  global.gc();
  await new Promise((resolve) => setTimeout(resolve, 10));

  let totalHeapDeltaBytes = 0;
  let validBatches = 0;
  let attempts = 0;
  const batchMeans = [];
  while (validBatches < batches && attempts < batches * 200) {
    attempts += 1;
    await sleep0();
    gcEvents = 0;
    const before = process.memoryUsage().heapUsed;
    for (let f = 0; f < batchFrames; f += 1) runFrame(f + attempts * 10000);
    const after = process.memoryUsage().heapUsed;
    await sleep0();
    if (gcEvents === 0 && after >= before) {
      const delta = after - before;
      totalHeapDeltaBytes += delta;
      batchMeans.push(delta / batchFrames);
      validBatches += 1;
    }
  }
  obs.disconnect();
  if (validBatches !== batches) throw new Error(`Only collected ${validBatches}/${batches} GC-free batches`);
  const meanFrameBytes = totalHeapDeltaBytes / (validBatches * batchFrames);
  batchMeans.sort((a, b) => a - b);
  return {
    scenario,
    instances: N,
    strideBytes: STRIDE,
    dirtyWritesPerFrame: 20,
    flushesPerFrame: 1,
    opsPerFrameDefinition: '1 op (frame) = 20 dirty range updates + 1 flushUploads; heapBytesPerWrite also reported',
    meanHeapBytesPerOp: Number(meanFrameBytes.toFixed(3)),
    medianHeapBytesPerOp: Number(batchMeans[Math.floor(batchMeans.length / 2)].toFixed(3)),
    meanHeapBytesPerFrame: Number(meanFrameBytes.toFixed(3)),
    meanHeapBytesPerDirtyWrite: Number((meanFrameBytes / 20).toFixed(3)),
    validBatches,
    attempts,
    batchFrames,
    cumulativeBufferDataCalls: uploader.bufferDataCalls,
    cumulativeBufferSubDataCalls: uploader.snapshot().bufferSubDataCalls,
  };
}

export function verifyAgainstLogicalModel(createFn) {
  const N = 512;
  const STRIDE = 64;
  const gl = makeNonRecordingGL();
  const uploader = createFn(gl, { capacityInstances: N, strideBytes: STRIDE });
  let expectedInstanceBytes = new Uint8Array(N * STRIDE);
  let expectedOrderU32 = new Uint32Array(0);
  let seed = 0x12345678;
  const rand = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  const readTarget = (target, byteLength) => {
    const out = new Uint8Array(byteLength);
    gl.getBufferSubData(target, 0, out);
    return out;
  };
  const ensureModelInstanceBytes = (byteLength) => {
    if (byteLength > expectedInstanceBytes.byteLength) {
      const grown = new Uint8Array(byteLength);
      grown.set(expectedInstanceBytes);
      expectedInstanceBytes = grown;
    }
  };
  const countDiffs = (actual, expected) => {
    let diffs = Math.abs(actual.byteLength - expected.byteLength);
    const n = Math.min(actual.byteLength, expected.byteLength);
    for (let i = 0; i < n; i += 1) if (actual[i] !== expected[i]) diffs += 1;
    return diffs;
  };

  let instanceDiffsTotal = 0;
  let orderDiffsTotal = 0;
  let checksRun = 0;

  for (let step = 0; step < 600; step += 1) {
    const ops = 1 + rand(10);
    for (let j = 0; j < ops; j += 1) {
      const kind = rand(7);
      if (kind === 0 || kind === 1) {
        const idx = rand(1100);
        const backing = new Uint8Array(64);
        for (let b = 0; b < 64; b += 1) backing[b] = (rand(255) + b + 1) & 0xff;
        const fieldOffset = rand(8) * 4;
        const byteLength = 4 + rand(4) * 4;
        uploader.writeInstance(idx, new Uint8Array(backing.buffer, 16, byteLength), fieldOffset, byteLength);
        const dstStart = idx * STRIDE + fieldOffset;
        ensureModelInstanceBytes(dstStart + byteLength);
        expectedInstanceBytes.set(backing.subarray(16, 16 + byteLength), dstStart);
      } else if (kind === 2) {
        const off = rand(25000);
        const srcBacking = Uint8Array.from({ length: 40 }, (_, i) => (i * 13 + step + j) & 0xff);
        const sub = srcBacking.subarray(5, 5 + 4 + rand(12));
        uploader.writeBytes(off, sub, sub.byteLength);
        ensureModelInstanceBytes(off + sub.byteLength);
        expectedInstanceBytes.set(sub, off);
      } else if (kind === 3) {
        const slot = rand(120);
        uploader.markDirtyRanges([[slot * STRIDE, slot * STRIDE + 32]]);
      } else if (kind === 4) {
        const prevLen = expectedOrderU32.length;
        const len = prevLen > 0 && rand(4) !== 0 ? prevLen : 1 + rand(700);
        const arr = new Uint32Array(len);
        for (let i = 0; i < len; i += 1) {
          arr[i] = i < prevLen ? expectedOrderU32[i] : ((i * 2654435761 + step) >>> 0);
        }
        let explicit;
        if (rand(2) === 0) {
          explicit = [];
          for (let r = 0; r < 1 + rand(3); r += 1) {
            const startIdx = rand(Math.max(1, len));
            const endIdx = Math.min(len, startIdx + 1 + rand(8));
            explicit.push([startIdx * 4, endIdx * 4]);
            for (let w = startIdx; w < endIdx; w += 1) arr[w] = (arr[w] + 101 + rand(50)) >>> 0;
          }
        }
        uploader.setOrderIndex(arr, explicit);
        expectedOrderU32 = arr;
      } else if (kind === 5) {
        uploader.flushUploads();
      } else if (kind === 6) {
        uploader.flushUploads();
        ensureModelInstanceBytes(uploader.byteLength);
        const instActual = readTarget(gl.ARRAY_BUFFER, uploader.byteLength);
        instanceDiffsTotal += countDiffs(instActual, expectedInstanceBytes.subarray(0, uploader.byteLength));
        const ordActual = readTarget(gl.ELEMENT_ARRAY_BUFFER, expectedOrderU32.byteLength);
        orderDiffsTotal += countDiffs(ordActual, new Uint8Array(expectedOrderU32.buffer, expectedOrderU32.byteOffset, expectedOrderU32.byteLength));
        checksRun += 1;
      }
    }
    if (step % 3 === 0) uploader.flushUploads();
  }
  uploader.flushUploads();
  ensureModelInstanceBytes(uploader.byteLength);
  const instActual = readTarget(gl.ARRAY_BUFFER, uploader.byteLength);
  instanceDiffsTotal += countDiffs(instActual, expectedInstanceBytes.subarray(0, uploader.byteLength));
  const ordActual = readTarget(gl.ELEMENT_ARRAY_BUFFER, expectedOrderU32.byteLength);
  orderDiffsTotal += countDiffs(ordActual, new Uint8Array(expectedOrderU32.buffer, expectedOrderU32.byteOffset, expectedOrderU32.byteLength));
  checksRun += 1;

  return {
    checksRun,
    instanceByteDiffs: instanceDiffsTotal,
    orderByteDiffs: orderDiffsTotal,
    pass: instanceDiffsTotal === 0 && orderDiffsTotal === 0,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const mod = await import(pathToFileURL(path.join(AUDIT_ROOT, 'src/gpu-uploader/buffer-uploader.mjs')).href);
  const afterCreate = mod.createInstanceBufferUploader;
  const scenarios = ['writeInstance-f32', 'writeBytes-u8', 'markDirtyRanges-direct-staging'];

  let results;
  if (opts.baselineRef) {
    const baselineLoaded = await loadBaselineFromGit(opts.baselineRef);
    const beforeCreate = baselineLoaded.createInstanceBufferUploader;
    const before = {};
    const after = {};
    for (const s of scenarios) {
      before[s] = await measureScenario(beforeCreate, s, opts.batches, opts.batchFrames);
      after[s] = await measureScenario(afterCreate, s, opts.batches, opts.batchFrames);
    }
    const reductions = {};
    for (const s of scenarios) {
      const b = before[s].meanHeapBytesPerOp;
      const n = after[s].meanHeapBytesPerOp;
      reductions[s] = {
        beforeHeapBytesPerOp: b,
        afterHeapBytesPerOp: n,
        beforeHeapBytesPerDirtyWrite: before[s].meanHeapBytesPerDirtyWrite,
        afterHeapBytesPerDirtyWrite: after[s].meanHeapBytesPerDirtyWrite,
        reductionPercent: Number(((1 - n / b) * 100).toFixed(2)),
        meets40PercentTarget: (1 - n / b) >= 0.4,
      };
    }
    const logicalModelVerification = {
      beforeBaseline: verifyAgainstLogicalModel(beforeCreate),
      afterOptimized: verifyAgainstLogicalModel(afterCreate),
    };
    baselineLoaded.cleanup();
    results = { before, after, reductions, logicalModelVerification };
  } else {
    const current = {};
    for (const s of scenarios) current[s] = await measureScenario(afterCreate, s, opts.batches, opts.batchFrames);
    results = { current };
  }

  const report = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    execArgv: process.execArgv,
    platform: `${process.platform} ${process.arch}`,
    method: 'GC-free batch heapUsed deltas: 32MB semi-space nursery, escape-sink non-recording GL stub, 50k-frame warmup, single initial gc (no per-batch gc to avoid code-flush re-JIT), batches with PerformanceObserver gc count > 0 discarded',
    baselineRef: opts.baselineRef,
    results,
  };
  if (opts.out) {
    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`Wrote ${outPath}`);
  } else {
    console.log(JSON.stringify(report, null, 2));
  }
}

function isMainEntry() {
  return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMainEntry()) {
  const hasSemiSpaceFlag = process.execArgv.some((a) => a.includes('max-semi-space-size'));
  if (!hasSemiSpaceFlag || typeof global.gc !== 'function') {
    const args = ['--expose-gc', '--max-semi-space-size=32', fileURLToPath(import.meta.url), ...process.argv.slice(2)];
    const res = spawnSync(process.execPath, args, { stdio: 'inherit' });
    process.exit(res.status === null ? 1 : res.status);
  } else {
    main().catch((err) => {
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    });
  }
}
