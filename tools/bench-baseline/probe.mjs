import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const KERNEL_PROBE_ASSET_PATHS = Object.freeze({
  framesPath: 'D:/Projects2027/lowpoly-game/typora-wt-layout/out/captured-idle-frames.json',
  wasmDir: 'D:/Projects2027/lowpoly-game/typora-wt-layout/out/analysis-41fca03',
  baselineJson: 'D:/Projects2027/lowpoly-game/typora-perf/out/b18-step2d/throughput-baseline-405bc22.json',
  wasmVersion: '41fca03',
});

const PROBE_ORDERS = Object.freeze(['517a423', 'd1', 'd2', 'stageR', '41fca03']);
const IDX_TIMER = [26, 27, 28, 30, 31, 32, 34, 35, 36];
const IDX_ELIXIR = [29, 33, 37];
const IDX_DECK = [6];
const IDX_BATTLE = [7];
const IDX_IDLE16 = [22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37];

let cachedKernelProbeAssets = null;

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function sumIdx(times, idxs) {
  let s = 0;
  for (const i of idxs) s += times[i];
  return s;
}

export function kernelProbeAssetsAvailable(paths = KERNEL_PROBE_ASSET_PATHS) {
  const required = [
    paths.framesPath,
    paths.baselineJson,
    ...PROBE_ORDERS.map((n) => path.join(paths.wasmDir, `wasm-${n}.wasm`)),
  ];
  return required.every((p) => {
    try { return fs.existsSync(p) && fs.statSync(p).size > 0; } catch { return false; }
  });
}

function getKernelProbeAssets(paths = KERNEL_PROBE_ASSET_PATHS) {
  if (cachedKernelProbeAssets) return cachedKernelProbeAssets;
  const rebased = JSON.parse(fs.readFileSync(paths.baselineJson, 'utf8'));
  const captured = JSON.parse(fs.readFileSync(paths.framesPath, 'utf8'));
  const frames = captured.frames.map((f) => Buffer.from(f.input, 'base64'));
  const mods = Object.fromEntries(PROBE_ORDERS.map((n) => [
    n,
    new WebAssembly.Module(fs.readFileSync(path.join(paths.wasmDir, `wasm-${n}.wasm`))),
  ]));
  const baseline = {
    timer9MedUs: rebased.newBaseline.timer9MedUs,
    elixir3MedUs: rebased.newBaseline.elixir3MedUs,
    idle16TotalUs: rebased.newBaseline.idle16TotalUs,
    deckUs: rebased.newBaseline.deckUs,
    battleUs: rebased.newBaseline.battleUs,
    aggregate18Us: rebased.newBaseline.aggregate18Us,
  };
  cachedKernelProbeAssets = { frames, mods, baseline, wasmVersion: paths.wasmVersion };
  return cachedKernelProbeAssets;
}

export function runKernelStepProbe(options = {}) {
  const label = String(options.label || 'kernel-step-probe');
  const thresholdPct = Number(options.thresholdPct ?? 25);
  if (!kernelProbeAssetsAvailable(options.paths || KERNEL_PROBE_ASSET_PATHS)) {
    return runCpuLoopProbe({ label: `${label}-cpu-fallback` });
  }
  const { frames, mods, baseline, wasmVersion } = getKernelProbeAssets(options.paths || KERNEL_PROBE_ASSET_PATHS);
  const rounds = Math.max(10, Math.trunc(options.rounds ?? 35));
  const warmupRounds = Math.min(rounds - 1, Math.trunc(options.warmupRounds ?? 5));
  const t0 = Date.now();
  const hrt = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? () => performance.now() * 1e6
    : () => Number(process.hrtime.bigint());

  function runOnce(name) {
    const api = new WebAssembly.Instance(mods[name], {}).exports;
    const times = [];
    for (let i = 0; i < frames.length; i += 1) {
      const frame = frames[i];
      const ptr = api.alloc(frame.length);
      new Uint8Array(api.memory.buffer, ptr, frame.length).set(frame);
      const t = hrt();
      api.kernel_step(ptr, frame.length);
      times.push((hrt() - t) / 1000);
    }
    return times;
  }

  const samples = Object.fromEntries(PROBE_ORDERS.map((n) => [n, { timer: [], elixir: [], deck: [], battle: [], total: [] }]));
  for (let round = 0; round < rounds; round += 1) {
    const order = round % 2 === 0 ? PROBE_ORDERS : [...PROBE_ORDERS].reverse();
    for (const name of order) {
      const times = runOnce(name);
      if (round < warmupRounds) continue;
      samples[name].timer.push(sumIdx(times, IDX_TIMER));
      samples[name].elixir.push(sumIdx(times, IDX_ELIXIR));
      samples[name].deck.push(sumIdx(times, IDX_DECK));
      samples[name].battle.push(sumIdx(times, IDX_BATTLE));
      samples[name].total.push(sumIdx(times, IDX_IDLE16));
    }
  }
  const byVersion = {};
  for (const name of PROBE_ORDERS) {
    const s = samples[name];
    byVersion[name] = {
      runs: s.timer.length,
      timer9MedUs: +median(s.timer).toFixed(1),
      elixir3MedUs: +median(s.elixir).toFixed(1),
      deckUs: +median(s.deck).toFixed(1),
      battleUs: +median(s.battle).toFixed(1),
      idle16TotalUs: +median(s.total).toFixed(1),
      aggregate18Us: +(median(s.total) + median(s.deck) + median(s.battle)).toFixed(1),
    };
  }
  const current = byVersion[wasmVersion];
  const pairs = {
    timer9MedUs: [current.timer9MedUs, baseline.timer9MedUs],
    elixir3MedUs: [current.elixir3MedUs, baseline.elixir3MedUs],
    idle16TotalUs: [current.idle16TotalUs, baseline.idle16TotalUs],
    deckUs: [current.deckUs, baseline.deckUs],
    battleUs: [current.battleUs, baseline.battleUs],
    aggregate18Us: [current.aggregate18Us, baseline.aggregate18Us],
  };
  const ratios = Object.fromEntries(Object.entries(pairs).map(([k, [cur, base]]) => [k, +(cur / base).toFixed(4)]));
  const ratioValues = Object.values(ratios);
  const deviationsPct = Object.fromEntries(Object.entries(ratios).map(([k, r]) => [k, +((r - 1) * 100).toFixed(1)]));
  const maxDeviationPct = Math.max(...Object.values(deviationsPct).map((x) => Math.abs(x)));
  const lower = (100 - thresholdPct) / 100;
  const upper = (100 + thresholdPct) / 100;
  const pass = ratioValues.every((r) => r >= lower && r <= upper);
  return {
    mode: 'kernel_step-38frame-41fca03-vs-405bc22',
    label,
    ts: new Date(t0).toISOString(),
    elapsedMs: Date.now() - t0,
    frames: frames.length,
    rounds,
    warmupRounds,
    current,
    baseline,
    ratios,
    ratioValues,
    primaryUs: current.aggregate18Us,
    maxDeviationPct,
    thresholdPct,
    pass,
  };
}

export function runCpuLoopProbe({ label = 'cpu-loop-probe', iterations = 12000000, reps = 5 } = {}) {
  const t0 = Date.now();
  const runOne = () => {
    let acc = 0;
    const start = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      acc = (acc + Math.imul((i ^ (acc & 1023)) >>> 0, 2654435761)) | 0;
      acc ^= acc >>> 13;
    }
    const ms = performance.now() - start;
    if (acc === 0x7fffffff) globalThis.__probeSink = acc;
    return +ms.toFixed(3);
  };
  runOne();
  const timesMs = [];
  for (let i = 0; i < reps; i += 1) timesMs.push(runOne());
  const medMs = median(timesMs);
  const deviationsPct = timesMs.map((t) => +(((t - medMs) / medMs) * 100).toFixed(2));
  const maxDeviationPct = Math.max(...deviationsPct.map((x) => Math.abs(x)));
  return {
    mode: 'node-cpu-fixed-loop',
    label,
    ts: new Date(t0).toISOString(),
    elapsedMs: Date.now() - t0,
    iterations,
    timesMs,
    primaryMs: medMs,
    primaryUs: medMs * 1000,
    maxDeviationPct: +maxDeviationPct.toFixed(2),
    pass: true,
  };
}

export function sampleLoadAverageSync({ seconds = 0 } = {}) {
  const read = () => {
    let idle = 0;
    let total = 0;
    for (const c of os.cpus()) {
      const t = c.times || {};
      idle += Number(t.idle) || 0;
      total += (Number(t.user) || 0) + (Number(t.nice) || 0) + (Number(t.sys) || 0) + (Number(t.idle) || 0) + (Number(t.irq) || 0);
    }
    return { idle, total };
  };
  const a = read();
  if (seconds > 0) {
    const spinUntil = Date.now() + seconds * 1000;
    while (Date.now() < spinUntil) { /* caller should prefer async */ }
  }
  const b = read();
  const dt = b.total - a.total;
  const di = b.idle - a.idle;
  const load = dt > 0 ? +(Math.max(0, Math.min(100, 100 * (1 - di / dt)))).toFixed(2) : null;
  return { ts: new Date().toISOString(), loadPct: load };
}

export async function sampleLoadAverage({ label = '', seconds = 2 } = {}) {
  const t0 = Date.now();
  const read = () => {
    let idle = 0;
    let total = 0;
    for (const c of os.cpus()) {
      const t = c.times || {};
      idle += Number(t.idle) || 0;
      total += (Number(t.user) || 0) + (Number(t.nice) || 0) + (Number(t.sys) || 0) + (Number(t.idle) || 0) + (Number(t.irq) || 0);
    }
    return { idle, total };
  };
  const pct = (x, y) => {
    const dt = y.total - x.total;
    const di = y.idle - x.idle;
    return dt > 0 ? +(Math.max(0, Math.min(100, 100 * (1 - di / dt)))).toFixed(2) : null;
  };
  const half = Math.max(250, Math.round((seconds * 1000) / 2));
  const s0 = read();
  await new Promise((r) => setTimeout(r, half));
  const s1 = read();
  await new Promise((r) => setTimeout(r, half));
  const s2 = read();
  const l1 = pct(s0, s1);
  const l2 = pct(s1, s2);
  const vals = [l1, l2].filter((x) => x !== null);
  return {
    label,
    ts: new Date(t0).toISOString(),
    loadPct: vals.length ? [l1, l2] : [],
    loadAvg: vals.length ? +(vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2) : null,
    loadMaxSubwindow: vals.length ? Math.max(...vals) : null,
  };
}
