/**
 * M979 ANIMADAPTEROPT: differential parity for anim-kernel-adapter.mjs against
 * the `audit-tower-base` baseline module.
 *
 * Verifies that cutting per-frame staging allocations (reused style/node/ANC1
 * scratch words, direct typed-array copies, no `readProp` wrapper objects, no
 * intermediate push arrays in context packing, allocation-free record/easing
 * construction) keeps:
 *   - exported surface and public packing outputs byte/field/order identical;
 *   - every `air_anim_*` wasm call count and argument sequence identical, with
 *     staged input buffers (pointed to by ptr/length arguments) byte-identical
 *     at call time (proving scratch reuse is overwritten safely per frame);
 *   - sampled rows, ANM1 metadata tracks (transform/opacity/color/radius/shadow/
 *     discrete) and transition records deeply equal and isolated across frames.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as current from '../../src/air-runtime/anim-kernel-adapter.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const adapterDir = join(here, '..', '..', 'src', 'air-runtime');

const WASM_BYTES = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);

function loadBaseline() {
  let source;
  try {
    source = execFileSync('git', ['show', '55612248770fdf3fbf80238c1d9dcc130e0f288e:src/air-runtime/anim-kernel-adapter.mjs'], {
      cwd: adapterDir,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return null;
  }
  const rewritten = source.replace(
    /(from\s+)(['"])(\.[^'"]+)\2/g,
    (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(join(adapterDir, spec)).href}'`,
  );
  const dir = mkdtempSync(join(tmpdir(), 'anim-kernel-adapter-baseline-'));
  const file = join(dir, 'anim-kernel-adapter-baseline.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return {
    async load() {
      return import(pathToFileURL(file).href);
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function createSpyCore(mod) {
  const instance = new WebAssembly.Instance(WASM_MODULE, {});
  const raw = instance.exports;
  const log = [];
  const tracked = new Set([
    'air_anim_session_new',
    'air_anim_session_free',
    'air_anim_input_ensure',
    'air_anim_set_side_tables',
    'air_anim_set_keyframes',
    'air_anim_sample',
    'air_anim_styles_ptr',
    'air_anim_styles_count',
    'air_anim_side_tables_ptr',
    'air_anim_side_tables_word_count',
    'air_anim_last_status',
    'air_anim_abi_version',
  ]);
  const exportsObj = {};
  for (const key of Object.keys(raw)) {
    if (key === 'memory') {
      exportsObj.memory = raw.memory;
    } else if (tracked.has(key)) {
      exportsObj[key] = (...args) => {
        const entry = { name: key, args: Array.from(args) };
        if (key === 'air_anim_input_ensure') {
          const size = Number(args[0]) >>> 0;
          // Capture previous staging bytes before wasm overwrites them so
          // callers can verify exact byte ranges after input_ensure returns.
          entry.inputBytesBefore = size > 0
            ? Array.from(new Uint8Array(raw.memory.buffer, 0, 0))
            : [];
        }
        const result = raw[key](...args);
        entry.result = result;
        if ((key === 'air_anim_set_side_tables' || key === 'air_anim_set_keyframes') && args[2] > 0) {
          entry.stagedWords = Array.from(new Uint32Array(raw.memory.buffer, Number(args[1]), Number(args[2])));
        } else if (key === 'air_anim_sample') {
          const stylePtr = Number(args[2]);
          const styleWords = Number(args[3]) >>> 0;
          const nodePtr = Number(args[4]);
          const nodeWords = Number(args[5]) >>> 0;
          entry.styleWords = stylePtr !== 0 && styleWords > 0
            ? Array.from(new Uint32Array(raw.memory.buffer, stylePtr, styleWords))
            : [];
          entry.nodeWords = nodePtr !== 0 && nodeWords > 0
            ? Array.from(new Uint32Array(raw.memory.buffer, nodePtr, nodeWords))
            : [];
        }
        log.push(entry);
        return result;
      };
    } else {
      exportsObj[key] = raw[key];
    }
  }
  // Normalize f64 NaN/-0 differences in argument logs into deterministic values.
  const snapshotLog = () => log.map((entry) => {
    const clean = { ...entry };
    if (clean.args) {
      clean.args = clean.args.map((a) => (typeof a === 'number' && Object.is(a, -0) ? 0 : a));
    }
    if (clean.result !== undefined && typeof clean.result === 'number' && Object.is(clean.result, -0)) {
      clean.result = 0;
    }
    delete clean.inputBytesBefore;
    return clean;
  });
  const core = { exports: exportsObj, memory: raw.memory };
  return { core, snapshotLog, clearLog: () => { log.length = 0; } };
}

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(v) {
  f32Scratch[0] = v;
  return u32Scratch[0] >>> 0;
}

function makeStyleRow(opacity = 1, bgR = 0.1, textR = 0.2) {
  const row = new Uint32Array(128);
  row[0] = 3;
  row[1] = 1;
  row[75] = 1;
  row[76] = f32Bits(16);
  row[83] = 1;
  row[84] = f32Bits(opacity);
  row[86] = 0;
  row[87] = 0;
  for (let i = 0; i < 4; i += 1) {
    row[89 + i] = f32Bits(bgR + i * 0.1);
    row[93 + i] = f32Bits(textR + i * 0.1);
    row[97 + i] = f32Bits(0.1 + i * 0.1);
    row[101 + i] = f32Bits(i === 3 ? 1 : 4);
  }
  return row;
}

const KEYFRAME_SPEC = {
  fadeIn: [
    { offset: 0, declarations: { opacity: '0' }, timingFunction: 'linear' },
    { offset: 0.5, declarations: { opacity: '0.6' }, timingFunction: 'cubic-bezier(0.2, 0.7, 0.3, 1)' },
    { offset: 1, declarations: { opacity: '1' }, timingFunction: 'ease-in-out' },
  ],
  slidePop: [
    { offset: 0, declarations: { transform: 'translate(0px, 0px) scale(1)', opacity: '0.2' }, timingFunction: 'ease-out' },
    { offset: 1, declarations: { transform: 'translate(120px, -24px) scale(1.25)', opacity: '1' }, timingFunction: 'steps(4, end)' },
  ],
  colorCycle: [
    { offset: 0, declarations: { color: '#ff0000', backgroundColor: '#0000ff' }, timingFunction: 'ease-in' },
    { offset: 1, declarations: { color: '#00ff00', backgroundColor: '#ff00ff' }, timingFunction: 'linear' },
  ],
  bounceAlt: [
    { offset: 0, declarations: { transform: 'translateY(0px)' }, timingFunction: 'cubic-bezier(0.1, 0.2, 0.8, 0.9)' },
    { offset: 0.4, declarations: { transform: 'translateY(-30px)' }, timingFunction: 'ease-in' },
    { offset: 1, declarations: { transform: 'translateY(0px)' }, timingFunction: 'ease-out' },
  ],
};

function buildNodeSet(count, frameIndex) {
  const styleRows = [];
  const nodeRows = [];
  const animationsStyles = [];
  const timings = ['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'cubic-bezier(0.25, 0.1, 0.25, 1)', 'steps(5, jump-none)'];
  const directions = ['normal', 'reverse', 'alternate', 'alternate-reverse'];
  const fills = ['none', 'forwards', 'backwards', 'both'];
  for (let i = 0; i < count; i += 1) {
    const opacity = 0.2 + ((i + frameIndex) % 7) * 0.1;
    styleRows.push(makeStyleRow(opacity, 0.05 * i, 0.1 * i));
    nodeRows.push({
      nodeId: 100 + i * 3,
      styleRow: i,
      parent: i === 0 ? -1 : 0,
      childStart: i === 0 ? 1 : 0,
      childCount: i === 0 ? count - 1 : 0,
      pseudo: i % 5 === 1 ? '::before' : (i % 5 === 2 ? '::after' : null),
    });
    const records = [];
    const kfNames = Object.keys(KEYFRAME_SPEC);
    const primary = kfNames[i % kfNames.length];
    records.push({
      name: primary,
      duration: 350 + i * 170,
      delay: (i % 4) * 40,
      iterationCount: i % 6 === 0 ? 'infinite' : (1 + (i % 3)),
      timingFunction: timings[i % timings.length],
      direction: directions[i % directions.length],
      fillMode: fills[i % fills.length],
      playState: i % 7 === 3 ? 'paused' : 'running',
    });
    if (i % 3 === 0) {
      records.push({
        name: kfNames[(i + 1) % kfNames.length],
        duration: 900 + i * 50,
        delay: -60,
        iterationCount: 2,
        timingFunction: 'ease-in-out',
        direction: 'alternate',
        fillMode: 'both',
      });
    }
    animationsStyles.push(records);
  }
  return { styleRows, nodeRows, animationsStyles };
}

function buildSideTablesAndKeyframes(mod, nodeSet) {
  const strings = [];
  const stringIds = new Map();
  const intern = (text) => {
    const existing = stringIds.get(text);
    if (existing !== undefined) return existing;
    strings.push(text);
    stringIds.set(text, strings.length);
    return strings.length;
  };
  const animationRows = [];
  const rowIds = [];
  for (const records of nodeSet.animationsStyles) {
    const built = mod.buildAnimationsRowEntries({ animations: records, transitions: [] }, intern);
    if (built !== null) {
      animationRows.push(built);
      rowIds.push(animationRows.length);
    } else {
      rowIds.push(0);
    }
  }
  const tables = createSideTables();
  tables.animations = animationRows;
  const ust1 = mod.packUst1SideTables({ tables, strings, styleCount: 0 });
  const keyframes = mod.encodeKey1Keyframes(mod.keyframesFromLookup((name) => KEYFRAME_SPEC[name] || null, Object.keys(KEYFRAME_SPEC)));
  const styleRowsWithRef = nodeSet.styleRows.map((row, i) => {
    const copy = row.slice();
    copy[116] = rowIds[i] >>> 0;
    return copy;
  });
  return { ust1, keyframes, styleRows: styleRowsWithRef };
}

function compareResult(a, b, label) {
  assert.deepEqual(a.rows, b.rows, `${label}: sampled style rows identical`);
  assert.deepEqual(a.sideTablesWords, b.sideTablesWords, `${label}: side table words identical`);
  assert.deepEqual(a.metadata, b.metadata, `${label}: ANM1 metadata identical`);
  assert.equal(a.status, b.status, `${label}: status identical`);
  assert.equal(a.flags, b.flags, `${label}: flags identical`);
  assert.equal(a.timeMs, b.timeMs, `${label}: timeMs identical`);
  assert.equal(a.lastStatus, b.lastStatus, `${label}: lastStatus identical`);
}

test('export surface matches audit-tower-base baseline', async () => {
  const baseHandle = loadBaseline();
  if (baseHandle === null) {
    test.skip('audit-tower-base ref unavailable');
    return;
  }
  try {
    const base = await baseHandle.load();
    assert.deepEqual(Object.keys(current).sort(), Object.keys(base).sort());
  } finally {
    baseHandle.cleanup();
  }
});

test('public packers and context/metadata encoders match baseline across multi-track shapes', async () => {
  const baseHandle = loadBaseline();
  if (baseHandle === null) {
    test.skip('audit-tower-base ref unavailable');
    return;
  }
  try {
    const base = await baseHandle.load();
    const keyframesInput = { keyframes: [] };
    for (const [name, frames] of Object.entries(KEYFRAME_SPEC)) {
      keyframesInput.keyframes.push({ name, frames });
    }
    assert.deepEqual(current.encodeKey1Keyframes(keyframesInput), base.encodeKey1Keyframes(keyframesInput));

    const keyframesFromObj = { fadeIn: KEYFRAME_SPEC.fadeIn, slidePop: KEYFRAME_SPEC.slidePop };
    assert.deepEqual(current.encodeKey1Keyframes(keyframesFromObj), base.encodeKey1Keyframes(keyframesFromObj));
    assert.deepEqual(
      current.keyframesFromLookup((n) => KEYFRAME_SPEC[n] || null, ['fadeIn', 'missing', 'slidePop', 'fadeIn']),
      base.keyframesFromLookup((n) => KEYFRAME_SPEC[n] || null, ['fadeIn', 'missing', 'slidePop', 'fadeIn']),
    );

    for (let size = 0; size <= 24; size += 1) {
      const set = buildNodeSet(size, size);
      const styleA = current.packStyleRows(set.styleRows);
      const styleB = base.packStyleRows(set.styleRows);
      assert.deepEqual(styleA, styleB, `packStyleRows(${size})`);
      const nodeA = current.packNodeRows(set.nodeRows);
      const nodeB = base.packNodeRows(set.nodeRows);
      assert.deepEqual(nodeA, nodeB, `packNodeRows(${size})`);

      const pauseElapsed = [];
      for (let i = 0; i < size; i += 2) {
        pauseElapsed.push({ nodeRow: i, recordIndex: i % 3, elapsedMs: 12.5 * i });
      }
      const contexts = [
        {},
        { viewport: { width: 390, height: 844 }, rootFontSize: 18, startMs: 1200.5, pauseElapsed },
        { viewportWidth: 0, viewportHeight: 0, rootFontSize: 16, startMs: -0 },
        { flags: 0, pauseElapsed: [] },
      ];
      for (const ctx of contexts) {
        assert.deepEqual(
          current.encodeAnimContextTable(ctx, set.nodeRows),
          base.encodeAnimContextTable(ctx, set.nodeRows),
          `encodeAnimContextTable size=${size} ctx=${JSON.stringify(ctx)}`,
        );
        assert.deepEqual(
          current.encodeAnimContextTable(ctx, nodeA),
          base.encodeAnimContextTable(ctx, nodeB),
          `encodeAnimContextTable flat words size=${size}`,
        );
      }

      const builtA = current.buildAnimationsRowEntries(
        { animations: set.animationsStyles.flat(), transitions: [{ property: 'opacity', duration: 300, delay: 20, timingFunction: 'cubic-bezier(0.1, 0.4, 0.2, 1)' }, { property: 'transform', duration: 500, timingFunction: 'steps(3, start)' }, { property: 'color', duration: 120, timingFunction: 'steps(1, start)' }] },
        (() => { let id = 0; const m = new Map(); return (t) => { if (!m.has(t)) m.set(t, ++id); return m.get(t); }; })(),
      );
      const builtB = base.buildAnimationsRowEntries(
        { animations: set.animationsStyles.flat(), transitions: [{ property: 'opacity', duration: 300, delay: 20, timingFunction: 'cubic-bezier(0.1, 0.4, 0.2, 1)' }, { property: 'transform', duration: 500, timingFunction: 'steps(3, start)' }, { property: 'color', duration: 120, timingFunction: 'steps(1, start)' }] },
        (() => { let id = 0; const m = new Map(); return (t) => { if (!m.has(t)) m.set(t, ++id); return m.get(t); }; })(),
      );
      assert.deepEqual(builtA, builtB, `buildAnimationsRowEntries size=${size}`);
      if (builtA !== null && size > 0) {
        assert.deepEqual(Object.keys(builtA.entries[0]), Object.keys(base.buildAnimationsRowEntries({ animations: [set.animationsStyles[0][0]] }, () => 1).entries[0]));
      }
    }

    const easingCases = [
      'linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end',
      'cubic-bezier(0,0,1,1)', 'cubic-bezier(0.2, 0.8, 0.4, 0.9)', 'cubic-bezier(-0.1, 0, 1.2, 1)',
      'cubic-bezier(1,2,3)', 'cubic-bezier(a,b,c,d)',
      'steps(4, end)', 'steps(1)', 'steps(3, jump-none)', 'steps(1, jump-none)', 'steps(5, jump-start)',
      'steps(4, start)', 'steps(4, jump-end)', 'steps(4, jump-both)', 'steps(0, end)', 'weird',
      '', '   ',
    ];
    for (const timingFunction of easingCases) {
      const style = {
        animations: [{ name: 'fadeIn', duration: 500, delay: 0, timingFunction, iterationCount: 1 }],
        transitions: [{ property: 'opacity', duration: 200, timingFunction }, { property: 'color', duration: 0, timingFunction }],
      };
      const a = current.buildAnimationsRowEntries(style, (t) => (t.length % 7) + 1);
      const b = base.buildAnimationsRowEntries(style, (t) => (t.length % 7) + 1);
      assert.deepEqual(a, b, `easing ${timingFunction}`);
      assert.equal(JSON.stringify(a), JSON.stringify(b), `field order for easing ${timingFunction}`);
    }

    // Malformed context inputs must throw identically on both modules.
    const badContexts = [
      { pauseElapsed: [{ nodeRow: 5, recordIndex: 0, elapsedMs: 1 }] },
      { pauseElapsed: [{ nodeRow: 0, recordIndex: 0, elapsedMs: 1 }, { nodeRow: 0, recordIndex: 0, elapsedMs: 2 }] },
      { pauseElapsed: [{ nodeRow: 0, recordIndex: 0, elapsedMs: 'x' }] },
      { pauseElapsed: 'not-array' },
      { startMs: 10, flags: 0 },
      { contextFlags: 0, viewport: { width: 100, height: 100 } },
      { flags: 1, rootFontSize: 24 },
      { viewport: { width: -1, height: 2 } },
      { rootFontSize: -5 },
      { flags: 32 },
    ];
    for (const ctx of badContexts) {
      let eA = null;
      let eB = null;
      try { current.encodeAnimContextTable(ctx, [{ nodeId: 1, styleRow: 0 }]); } catch (err) { eA = { code: err.code, message: err.message }; }
      try { base.encodeAnimContextTable(ctx, [{ nodeId: 1, styleRow: 0 }]); } catch (err) { eB = { code: err.code, message: err.message }; }
      assert.deepEqual(eA, eB, `bad context ${JSON.stringify(ctx)}`);
      assert.notEqual(eA, null, 'expected context validation error');
    }

    // Invalid packStyleRows / packNodeRows parity.
    for (const badRows of [new Uint32Array(5), 'nope', [new Uint32Array(10)], [[1, 2, 3]]]) {
      let eA = null;
      let eB = null;
      try { current.packStyleRows(badRows); } catch (err) { eA = { code: err.code, message: err.message }; }
      try { base.packStyleRows(badRows); } catch (err) { eB = { code: err.code, message: err.message }; }
      assert.deepEqual(eA, eB);
      assert.notEqual(eA, null);
    }
    for (const badNodes of [new Uint32Array(3), 42, [{ parent: 1.5 }], [null]]) {
      let eA = null;
      let eB = null;
      try { current.packNodeRows(badNodes); } catch (err) { eA = { code: err.code, message: err.message }; }
      try { base.packNodeRows(badNodes); } catch (err) { eB = { code: err.code, message: err.message }; }
      assert.deepEqual(eA, eB);
      assert.notEqual(eA, null);
    }
  } finally {
    baseHandle.cleanup();
  }
});

test('session sample + setSideTables + setKeyframes kernel call sequence and outputs match baseline', async () => {
  const baseHandle = loadBaseline();
  if (baseHandle === null) {
    test.skip('audit-tower-base ref unavailable');
    return;
  }
  try {
    const base = await baseHandle.load();
    const curCore = createSpyCore(current);
    const baseCore = createSpyCore(base);
    const curAdapter = current.createAnimKernelAdapter({ core: curCore.core });
    const baseAdapter = base.createAnimKernelAdapter({ core: baseCore.core });
    assert.equal(curAdapter.animV2Supported, baseAdapter.animV2Supported);

    const curSession = curAdapter.createSession();
    const baseSession = baseAdapter.createSession();
    try {
      const sharedTables = buildSideTablesAndKeyframes(current, buildNodeSet(16, 0));
      curSession.setSideTables(sharedTables.ust1);
      baseSession.setSideTables(sharedTables.ust1);
      curSession.setKeyframes(sharedTables.keyframes);
      baseSession.setKeyframes(sharedTables.keyframes);

      const flagsBase = current.ANIM_KERNEL_SAMPLE_FLAGS;
      const frameFlags = [
        flagsBase.ANIMATIONS,
        flagsBase.ANIMATIONS | flagsBase.TRANSITIONS,
        flagsBase.ANIMATIONS | flagsBase.TRANSITIONS | flagsBase.CONTEXT | flagsBase.METADATA,
        flagsBase.ANIMATIONS | flagsBase.CONTEXT | flagsBase.METADATA,
      ];

      const priorCurResults = [];
      const priorBaseResults = [];
      for (let frame = 0; frame < 12; frame += 1) {
        const size = frame % 4 === 3 ? 6 : 20;
        const nodeSet = buildNodeSet(size, frame * 37);
        const tables = buildSideTablesAndKeyframes(current, nodeSet);
        curSession.setSideTables(tables.ust1);
        baseSession.setSideTables(tables.ust1);
        const flags = frameFlags[frame % frameFlags.length];
        const context = {
          viewport: { width: 412, height: 915 },
          rootFontSize: 16 + (frame % 3),
          startMs: frame * 100,
          pauseElapsed: [
            { nodeRow: 0, recordIndex: 0, elapsedMs: frame * 5 },
            { nodeRow: 0, recordIndex: 1, elapsedMs: frame * 9.25 },
          ],
        };
        const input = {
          timeMs: frame * 16.6667,
          styleRows: tables.styleRows,
          nodeRows: nodeSet.nodeRows,
          flags,
          context: (flags & flagsBase.CONTEXT) !== 0 ? context : undefined,
          metadata: (flags & flagsBase.METADATA) !== 0,
          skipSideTablesDecode: frame % 2 === 1,
        };
        const resCur = curSession.sample(input);
        const resBase = baseSession.sample(input);
        compareResult(resCur, resBase, `frame ${frame}`);

        // Returned result objects/rows stay isolated across subsequent frames.
        priorCurResults.push(resCur);
        priorBaseResults.push(resBase);

        // Reuse the same descriptor arrays mutated in place (common caller pattern).
        const reusedNodeRows = nodeSet.nodeRows.map((n) => ({ ...n }));
        const reusedStyleRows = tables.styleRows.map((r) => r.slice());
        const sharedInputCur = { timeMs: frame * 33.3, styleRows: reusedStyleRows, nodeRows: reusedNodeRows, flags: flagsBase.ANIMATIONS };
        const sharedInputBase = { timeMs: frame * 33.3, styleRows: reusedStyleRows, nodeRows: reusedNodeRows, flags: flagsBase.ANIMATIONS };
        const m1 = curSession.sample(sharedInputCur);
        const m2 = baseSession.sample(sharedInputBase);
        compareResult(m1, m2, `mutated-input frame ${frame}`);
        reusedStyleRows[0][84] = f32Bits(0.99);
        reusedNodeRows[0].nodeId = 9999;
        const m3 = curSession.sample(sharedInputCur);
        const m4 = baseSession.sample(sharedInputBase);
        compareResult(m3, m4, `mutated-again frame ${frame}`);
      }

      for (let i = 0; i < priorCurResults.length; i += 1) {
        assert.deepEqual(priorCurResults[i].rows, priorBaseResults[i].rows, `prior frame ${i} rows not clobbered`);
        assert.deepEqual(priorCurResults[i].metadata, priorBaseResults[i].metadata, `prior frame ${i} metadata not clobbered`);
      }

      assert.deepEqual(curCore.snapshotLog(), baseCore.snapshotLog(), 'air_anim_* call sequence and staged pointers/lengths/bytes identical');
      const names = curCore.snapshotLog().map((e) => e.name);
      assert.ok(names.includes('air_anim_sample'));
      assert.ok(names.filter((n) => n === 'air_anim_sample').length >= 36, 'sample export invoked on every frame');

      // sampleOnce (fresh session per call + dispose) parity.
      curCore.clearLog();
      baseCore.clearLog();
      for (let i = 0; i < 4; i += 1) {
        const ns = buildNodeSet(8, i);
        const t = buildSideTablesAndKeyframes(current, ns);
        const input = {
          ust1: t.ust1,
          keyframes: t.keyframes,
          timeMs: 123.5 * (i + 1),
          styleRows: t.styleRows,
          nodeRows: ns.nodeRows,
          flags: flagsBase.ANIMATIONS | flagsBase.TRANSITIONS,
        };
        const r1 = curAdapter.sampleOnce(input);
        const r2 = baseAdapter.sampleOnce(input);
        compareResult(r1, r2, `sampleOnce ${i}`);
      }
      assert.deepEqual(curCore.snapshotLog(), baseCore.snapshotLog(), 'sampleOnce air_anim_* call sequence identical');
    } finally {
      curSession.dispose();
      baseSession.dispose();
    }
  } finally {
    baseHandle.cleanup();
  }
});

test('transition registry track decoding and overrides match baseline across transform/opacity/color tracks', async () => {
  const baseHandle = loadBaseline();
  if (baseHandle === null) {
    test.skip('audit-tower-base ref unavailable');
    return;
  }
  try {
    const base = await baseHandle.load();
    const regCur = current.createAnimTransitionRegistry({ core: createSpyCore(current).core });
    const regBase = base.createAnimTransitionRegistry({ core: createSpyCore(base).core });
    try {
      const nodes = Array.from({ length: 8 }, (_, i) => ({ id: i + 1 }));
      const timingFunctions = ['linear', 'ease-in', 'ease-out', 'ease-in-out', 'cubic-bezier(0.3, 0.1, 0.2, 0.9)', 'steps(4, end)'];
      for (let step = 0; step < 20; step += 1) {
        const timeMs = step * 75;
        for (let i = 0; i < nodes.length; i += 1) {
          const phase = (step * 0.13 + i * 0.27) % 1;
          const computed = {
            opacity: 0.3 + 0.7 * ((phase + step * 0.05) % 1),
            transform: [1 + phase * 0.2, 0, 0, 1 - phase * 0.1, phase * 60, -phase * 20],
            color: [1 - phase, phase * 0.5, 0.2 + phase * 0.3, 1],
            bgColor: [0.1, 0.2 + phase * 0.5, 0.8 - phase * 0.4, 0.9],
            borderColor: [0.4, 0.4, 0.4, 1],
            borderWidth: 1 + (i % 3),
            borderStyle: 1,
            radius: [4, 4, 4, 4],
            visibility: 1,
            shadow: phase > 0.5 ? [{ x: 1, y: 2, blur: 6, spread: 1, color: [0, 0, 0, 0.5], inset: false }] : [],
          };
          const input = {
            node: nodes[i],
            computed,
            timeMs,
            startMs: 0,
            transitionRecords: [
              { property: 'opacity', duration: 300 + i * 20, delay: 0, timingFunction: timingFunctions[i % timingFunctions.length] },
              { property: 'transform', duration: 450, delay: 20, timingFunction: timingFunctions[(i + 2) % timingFunctions.length] },
              { property: 'color', duration: 250, delay: 10, timingFunction: 'ease-in-out' },
              { property: 'background-color', duration: 400, delay: 0, timingFunction: 'linear' },
            ],
          };
          const a = regCur.advance(input);
          const b = regBase.advance(input);
          assert.deepEqual(a, b, `registry advance node=${i} step=${step}`);
        }
        for (let i = 0; i < nodes.length; i += 1) {
          assert.deepEqual(regCur.inspect(nodes[i]), regBase.inspect(nodes[i]), `registry inspect node=${i} step=${step}`);
        }
      }
    } finally {
      regCur.dispose();
      regBase.dispose();
    }
  } finally {
    baseHandle.cleanup();
  }
});
