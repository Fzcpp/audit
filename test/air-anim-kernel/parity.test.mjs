/**
 * M203 parity gate: Rust `audit-anim-kernel` (`air_anim_*` wasm artifact)
 * vs the JS animation/transition oracle in `./oracle.mjs`, which runs the
 * production `sampleAnimatedStyle` / `createTransitionRegistryOracle` code
 * from `src/air-runtime/render-plan-anim-records.mjs`; CSS timing functions
 * (keywords, `cubic-bezier()`, `steps()`) are evaluated through the
 * value-core kernel adapter (`evaluateTimingFunction`).
 *
 * Every case builds a UST1 side-table doc, a KEY1 keyframes blob, StyleRecord
 * v2 rows and AnimNodeRow trees, runs `air_anim_sample`, and compares the
 * decoded output row / output side tables against the JS oracle for the same
 * inputs at the same virtual clock.
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const DIST_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const distV5Exports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(DIST_V5_URL)))),
  {},
).exports;
const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(
  createValueCoreAdapter({ exports: distV5Exports, memory: distV5Exports.memory }),
);
after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

import {
  AnimKernel,
  instantiateAnimKernel,
  encodeKey1,
  makeStringPool,
  animationEntry,
  transitionEntry,
  transformRow,
  shadowLayer,
  shadowRow,
  encodeUst1Doc,
  decodeUst1Doc,
  makeStyleRow,
  makeNodeRow,
  concatRows,
  outputTables,
  decodeSampleRow,
  SIDE_REF_NONE,
} from './wasm.mjs';
import {
  runJsVisitWithKeyframes,
  createTransitionRegistry,
  assertSampleMatches,
  decodeStatic,
  assertStrictDecode,
} from './oracle.mjs';
import {
  decodeStyleRecordV2Strict,
  STYLE_V2_REV1_TRANSFORM_PCT,
} from '../../src/air-contracts/style-record-v2.mjs';

function parseDeclString(text) {
  const out = {};
  for (const part of String(text).split(';')) {
    const idx = part.indexOf(':');
    if (idx < 0) continue;
    out[part.slice(0, idx).trim().toLowerCase()] = part.slice(idx + 1).trim();
  }
  return out;
}

function keyframesForJs(keyframes) {
  const out = {};
  for (const kf of keyframes) {
    const frames = kf.frames.map((f) => {
      const declarations = { ...(typeof f.declarations === 'string' ? parseDeclString(f.declarations) : f.declarations) };
      if (f.timingFunction) declarations['animation-timing-function'] = f.timingFunction;
      return { offset: f.offset, declarations };
    });
    out[kf.name.trim().toLowerCase()] = frames;
  }
  return out;
}

async function kernelFixture() {
  const instance = await instantiateAnimKernel();
  return new AnimKernel(instance);
}

/** Run one single-node sample + JS oracle comparison. */
async function checkOne({
  kernel,
  doc,
  keyframes,
  styleRow,
  timeMs,
  flags = 3,
  nodeId = 1,
  pseudo = 0,
  registry = createTransitionRegistry(),
  nodeObj = {},
  prefix = '',
}) {
  const bytes = encodeUst1Doc(doc);
  const handle = kernel.newSession();
  try {
    assert.equal(kernel.setSideTablesBytes(handle, bytes), 0, 'set_side_tables');
    if (keyframes) assert.equal(kernel.setKeyframes(handle, encodeKey1({ keyframes })), 0, 'set_keyframes');
    const node = makeNodeRow({ nodeId, styleRow: 0, pseudo });
    const res = kernel.sample(handle, timeMs, concatRows([styleRow]), concatRows([node]), flags);
    assert.equal(res.status, 0, `sample status (${prefix})`);
    assert.equal(res.lastStatus, 0);
    const decoded = decodeUst1Doc(bytes);
    const tables = outputTables(decoded, res.sideWords).tables;
    assertStrictDecode(assert, res.rows[0], tables, `strict ${prefix}`);
    const actual = decodeSampleRow(res.rows[0], tables);
    const js = runJsVisitWithKeyframes({
      row: styleRow,
      tables: decoded.tables,
      strings: decoded.strings,
      keyframesByLowerName: keyframesForJs(keyframes || []),
      timeMs,
      registry,
      nodeObj,
      pseudoKey: pseudo === 1 ? '::before' : (pseudo === 2 ? '::after' : ''),
      flags,
    });
    assertSampleMatches(assert, actual, js.final, prefix || `t=${timeMs}`);
    return { res, decoded, actual, js };
  } finally {
    kernel.freeSession(handle);
  }
}

test('animation parity: opacity, delay, fill modes, iteration, direction, pause', async () => {
  const kernel = await kernelFixture();
  const pool = makeStringPool();
  const styleRow = makeStyleRow({ opacity: 0.9, animationsRef: 1 });
  const keyframes = [
    { name: 'fade', frames: [
      { offset: 0, declarations: { opacity: '0' } },
      { offset: 1, declarations: { opacity: '1' } },
    ] },
  ];
  const base = {
    animations: [{ entries: [animationEntry(pool, {
      name: 'fade', duration: 1, delay: 0.2, timing: 'linear', iterationCount: 1,
      direction: 'normal', fillMode: 'both', playState: 'running',
    })] }],
    strings: pool.strings,
  };
  for (const t of [0, 100, 200, 250, 700, 1200, 1500]) {
    await checkOne({ kernel, doc: base, keyframes, styleRow, timeMs: t, flags: 1, prefix: `fade/fill-both t=${t}` });
  }

  // Infinite + alternate direction.
  const pool2 = makeStringPool();
  const alt = {
    animations: [{ entries: [animationEntry(pool2, {
      name: 'pulse', duration: 0.5, timing: 'linear', iterationCount: 'infinite',
      direction: 'alternate', fillMode: 'none', playState: 'running',
    })] }],
    strings: pool2.strings,
  };
  const pulseKf = [
    { name: 'pulse', frames: [
      { offset: 0, declarations: { opacity: '0.2' } },
      { offset: 1, declarations: { opacity: '1' } },
    ] },
  ];
  for (const t of [0, 125, 250, 500, 625, 750, 1000, 1125]) {
    await checkOne({ kernel, doc: alt, keyframes: pulseKf, styleRow: makeStyleRow({ animationsRef: 1 }), timeMs: t, flags: 1, prefix: `pulse t=${t}` });
  }

  // Reverse + finite 2 iterations + forwards fill.
  const pool3 = makeStringPool();
  const rev = {
    animations: [{ entries: [animationEntry(pool3, {
      name: 'pulse', duration: 0.5, timing: 'linear', iterationCount: 2,
      direction: 'reverse', fillMode: 'forwards', playState: 'running',
    })] }],
    strings: pool3.strings,
  };
  for (const t of [0, 100, 250, 600, 1000, 1500]) {
    await checkOne({ kernel, doc: rev, keyframes: pulseKf, styleRow: makeStyleRow({ animationsRef: 1 }), timeMs: t, flags: 1, prefix: `reverse t=${t}` });
  }

  // Paused freezes at elapsed 0 (delay/fill still apply); compare at two clocks.
  const pool4 = makeStringPool();
  const paused = {
    animations: [{ entries: [animationEntry(pool4, {
      name: 'fade', duration: 1, delay: 0.2, timing: 'linear', iterationCount: 1,
      direction: 'normal', fillMode: 'both', playState: 'paused',
    })] }],
    strings: pool4.strings,
  };
  for (const t of [0, 500, 1500]) {
    await checkOne({ kernel, doc: paused, keyframes, styleRow: makeStyleRow({ animationsRef: 1 }), timeMs: t, flags: 1, prefix: `paused t=${t}` });
  }
});

test('animation parity: colors, premultiplied mix and two-pass currentColor', async () => {
  const kernel = await kernelFixture();
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [animationEntry(pool, { name: 'accent', duration: 1, timing: 'linear' })] }],
    strings: pool.strings,
  };
  const keyframes = [
    { name: 'accent', frames: [
      { offset: 0, declarations: { color: 'rgb(255, 0, 0)', 'background-color': 'currentColor', 'border-color': 'currentColor' } },
      { offset: 1, declarations: { color: 'rgb(0, 0, 255)', 'background-color': 'currentColor', 'border-color': 'currentColor' } },
    ] },
  ];
  const styleRow = makeStyleRow({
    color: [0.25, 0.5, 0.75, 1],
    bgColor: [0.1, 0.1, 0.1, 1],
    borderColor: [0.2, 0.2, 0.2, 1],
    animationsRef: 1,
  });
  for (const t of [0, 250, 500, 750, 1000]) {
    await checkOne({ kernel, doc, keyframes, styleRow, timeMs: t, flags: 1, prefix: `currentColor t=${t}` });
  }

  // Animated color endpoint `currentColor` itself resolves against the static
  // style color (cycle-safe); background-color still interpolates.
  const pool2 = makeStringPool();
  const doc2 = {
    animations: [{ entries: [animationEntry(pool2, { name: 'cyc', duration: 1, timing: 'linear' })] }],
    strings: pool2.strings,
  };
  const kf2 = [
    { name: 'cyc', frames: [
      { offset: 0, declarations: { color: 'currentColor', 'background-color': 'rgb(0, 255, 0)' } },
      { offset: 1, declarations: { color: 'currentColor', 'background-color': 'rgb(0, 0, 255)' } },
    ] },
  ];
  for (const t of [0, 250, 500, 1000]) {
    await checkOne({ kernel, doc: doc2, keyframes: kf2, styleRow, timeMs: t, flags: 1, prefix: `cycle-safe t=${t}` });
  }

  // Premultiplied alpha color interpolation.
  const pool3 = makeStringPool();
  const doc3 = {
    animations: [{ entries: [animationEntry(pool3, { name: 'alpha', duration: 1, timing: 'linear' })] }],
    strings: pool3.strings,
  };
  const kf3 = [
    { name: 'alpha', frames: [
      { offset: 0, declarations: { color: 'rgba(255, 0, 0, 0)' } },
      { offset: 1, declarations: { color: 'rgba(0, 0, 255, 1)' } },
    ] },
  ];
  for (const t of [0, 250, 500, 750, 1000]) {
    await checkOne({ kernel, doc: doc3, keyframes: kf3, styleRow, timeMs: t, flags: 1, prefix: `alpha t=${t}` });
  }

  // background shorthand carries background-color; border-color 4-token expansion.
  const pool4 = makeStringPool();
  const doc4 = {
    animations: [{ entries: [animationEntry(pool4, { name: 'sh', duration: 1, timing: 'linear' })] }],
    strings: pool4.strings,
  };
  const kf4 = [
    { name: 'sh', frames: [
      { offset: 0, declarations: { background: 'rgb(255, 0, 0)', 'border-color': 'rgb(255, 0, 0) rgb(0, 255, 0)' } },
      { offset: 1, declarations: { background: 'rgb(0, 0, 255)', 'border-color': 'rgb(0, 0, 255) rgb(0, 0, 0)' } },
    ] },
  ];
  for (const t of [0, 500, 1000]) {
    await checkOne({ kernel, doc: doc4, keyframes: kf4, styleRow, timeMs: t, flags: 1, prefix: `shorthand t=${t}` });
  }
});

test('animation parity: transform, border width, radius, border-style, visibility, easing steps', async () => {
  const kernel = await kernelFixture();
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [animationEntry(pool, { name: 'move', duration: 1, timing: 'linear' })] }],
    strings: pool.strings,
  };
  const keyframes = [
    { name: 'move', frames: [
      { offset: 0, declarations: {
        transform: 'translateX(0px) rotate(0deg)',
        'border-width': '0px',
        'border-radius': '0px',
        'border-style': 'solid',
        visibility: 'hidden',
      } },
      { offset: 1, declarations: {
        transform: 'translateX(100px) rotate(90deg)',
        'border-width': '8px',
        'border-radius': '12px',
        'border-style': 'dashed',
        visibility: 'visible',
      } },
    ] },
  ];
  const styleRow = makeStyleRow({
    transformRef: 1,
    borderWidths: [2, 2, 2, 2],
    radius: [4, 4, 4, 4],
    borderStyle: 1,
    visibility: 1,
    animationsRef: 1,
  });
  const docBase = { ...doc, transforms: [transformRow([1, 0, 0, 1, 5, 6])] };
  // static transform row present: animation transform overrides word 110.
  for (const t of [0, 250, 500, 750, 1000]) {
    await checkOne({ kernel, doc: docBase, keyframes, styleRow, timeMs: t, flags: 1, prefix: `move t=${t}` });
  }
  // No static transform row (identity fallback).
  const rowNoTransform = makeStyleRow({
    borderWidths: [2, 2, 2, 2],
    radius: [4, 4, 4, 4],
    borderStyle: 1,
    visibility: 1,
    animationsRef: 1,
  });
  for (const t of [0, 500]) {
    await checkOne({ kernel, doc, keyframes, styleRow: rowNoTransform, timeMs: t, flags: 1, prefix: `move-nostatic t=${t}` });
  }

  // per-segment easing from the starting stop (steps) + border radius/width
  // discrete/linear rules + visibility rule at eased 0 and inside segment.
  const pool2 = makeStringPool();
  const doc2 = {
    animations: [{ entries: [animationEntry(pool2, { name: 'segs', duration: 1, timing: 'linear' })] }],
    strings: pool2.strings,
  };
  const kf2 = [
    { name: 'segs', frames: [
      { offset: 0, timingFunction: 'steps(2, end)', declarations: { opacity: '0', 'border-style': 'solid', visibility: 'hidden' } },
      { offset: 0.5, timingFunction: 'steps(4, jump-start)', declarations: { opacity: '1', 'border-style': 'dashed', visibility: 'visible' } },
      { offset: 1, declarations: { opacity: '0', 'border-style': 'dotted', visibility: 'hidden' } },
    ] },
  ];
  for (const t of [0, 125, 250, 375, 500, 625, 750, 875, 1000]) {
    await checkOne({ kernel, doc: doc2, keyframes: kf2, styleRow: makeStyleRow({ animationsRef: 1 }), timeMs: t, flags: 1, prefix: `segs t=${t}` });
  }

  // cubic-bezier + ease-in-out + jump-both keywords.
  for (const timing of ['ease', 'ease-in', 'ease-out', 'ease-in-out', 'cubic-bezier(0.1, 0.7, 1, 0.1)', 'steps(3, jump-both)', 'step-start', 'step-end']) {
    const p = makeStringPool();
    const d = {
      animations: [{ entries: [animationEntry(p, { name: 'e', duration: 1, timing })] }],
      strings: p.strings,
    };
    const kf = [
      { name: 'e', frames: [
        { offset: 0, declarations: { opacity: '0' } },
        { offset: 1, declarations: { opacity: '1' } },
      ] },
    ];
    for (const t of [0, 125, 250, 500, 750, 1000]) {
      await checkOne({ kernel, doc: d, keyframes: kf, styleRow: makeStyleRow({ animationsRef: 1 }), timeMs: t, flags: 1, prefix: `${timing} t=${t}` });
    }
  }
});

test('animation parity: box-shadow / text-shadow layers and discrete rules', async () => {
  const kernel = await kernelFixture();
  const staticShadow = shadowRow(3, [
    shadowLayer({ x: 2, y: 4, blur: 6, spread: 1, color: [1, 0, 0, 0.5] }),
    shadowLayer({ x: 1, y: 1, blur: 2, spread: 0, color: [0.2, 0.4, 0.6, 0.8] }),
  ], { boxLayers: 1, textLayers: 1 });
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [animationEntry(pool, { name: 'glow', duration: 1, timing: 'linear' })] }],
    transforms: [],
    shadows: [staticShadow],
    strings: pool.strings,
  };
  const keyframes = [
    { name: 'glow', frames: [
      { offset: 0, declarations: { 'box-shadow': '0px 0px 0px rgba(0, 0, 0, 0)', 'text-shadow': '0px 0px 0px rgba(255, 255, 255, 0)' } },
      { offset: 1, declarations: { 'box-shadow': '4px 8px 12px 2px rgba(0, 0, 0, 0.5)', 'text-shadow': '2px 3px 4px rgba(255, 0, 0, 1)' } },
    ] },
  ];
  const styleRow = makeStyleRow({ shadowRef: 1, animationsRef: 1 });
  for (const t of [0, 250, 500, 750, 1000]) {
    await checkOne({ kernel, doc, keyframes, styleRow, timeMs: t, flags: 1, prefix: `glow t=${t}` });
  }

  // inset mismatch -> discrete flip.
  const pool2 = makeStringPool();
  const doc2 = {
    animations: [{ entries: [animationEntry(pool2, { name: 'ins', duration: 1, timing: 'linear' })] }],
    shadows: [staticShadow],
    strings: pool2.strings,
  };
  const kf2 = [
    { name: 'ins', frames: [
      { offset: 0, declarations: { 'box-shadow': '0px 0px 0px 0px rgb(255, 0, 0)' } },
      { offset: 1, declarations: { 'box-shadow': 'inset 0px 0px 0px 0px rgb(0, 0, 255)' } },
    ] },
  ];
  for (const t of [250, 500, 750]) {
    await checkOne({ kernel, doc: doc2, keyframes: kf2, styleRow: makeStyleRow({ shadowRef: 1, animationsRef: 1 }), timeMs: t, flags: 1, prefix: `inset t=${t}` });
  }

  // animation to `box-shadow: none` keeps the static text-shadow half.
  const pool3 = makeStringPool();
  const doc3 = {
    animations: [{ entries: [animationEntry(pool3, { name: 'off', duration: 1, timing: 'linear' })] }],
    shadows: [staticShadow],
    strings: pool3.strings,
  };
  const kf3 = [
    { name: 'off', frames: [
      { offset: 0, declarations: { 'box-shadow': '2px 2px 2px rgb(255, 0, 0)' } },
      { offset: 1, declarations: { 'box-shadow': 'none' } },
    ] },
  ];
  for (const t of [0, 500, 1000]) {
    await checkOne({ kernel, doc: doc3, keyframes: kf3, styleRow: makeStyleRow({ shadowRef: 1, animationsRef: 1 }), timeMs: t, flags: 1, prefix: `to-none t=${t}` });
  }

  // text-shadow spread endpoint is invalid -> discrete fallback.
  const pool4 = makeStringPool();
  const doc4 = {
    animations: [{ entries: [animationEntry(pool4, { name: 'ts', duration: 1, timing: 'linear' })] }],
    shadows: [staticShadow],
    strings: pool4.strings,
  };
  const kf4 = [
    { name: 'ts', frames: [
      { offset: 0, declarations: { 'text-shadow': '0px 0px 0px rgb(255, 0, 0)' } },
      { offset: 0.5, declarations: { 'text-shadow': '0px 0px 0px 2px rgb(255, 0, 0)' } },
      { offset: 1, declarations: { 'text-shadow': '0px 0px 0px rgb(0, 0, 255)' } },
    ] },
  ];
  for (const t of [100, 250, 400, 600, 900]) {
    await checkOne({ kernel, doc: doc4, keyframes: kf4, styleRow: makeStyleRow({ shadowRef: 1, animationsRef: 1 }), timeMs: t, flags: 1, prefix: `text-discrete t=${t}` });
  }

  // currentColor inside shadow colors resolves against the animated color.
  const pool5 = makeStringPool();
  const doc5 = {
    animations: [{ entries: [animationEntry(pool5, { name: 'sc', duration: 1, timing: 'linear' })] }],
    shadows: [shadowRow(1, [shadowLayer({ x: 0, y: 0, blur: 1, spread: 0, color: [1, 1, 1, 1] })])],
    strings: pool5.strings,
  };
  const kf5 = [
    { name: 'sc', frames: [
      { offset: 0, declarations: { color: 'rgb(255, 0, 0)', 'box-shadow': '1px 1px 2px currentColor' } },
      { offset: 1, declarations: { color: 'rgb(0, 0, 255)', 'box-shadow': '3px 3px 4px currentColor' } },
    ] },
  ];
  for (const t of [0, 500, 1000]) {
    await checkOne({ kernel, doc: doc5, keyframes: kf5, styleRow: makeStyleRow({ shadowRef: 1, animationsRef: 1, color: [0, 1, 0, 1] }), timeMs: t, flags: 1, prefix: `shadow-currentColor t=${t}` });
  }

  // Multi-record text-shadow endpoint synthesis: a later record without 0%/100%
  // endpoints synthesizes from the previous record's (transparent) text-shadow
  // array, which JS normalizes (drops alpha-0 layers) before interpolating.
  const pool6 = makeStringPool();
  const doc6 = {
    animations: [{ entries: [
      animationEntry(pool6, { name: 'tsA', duration: 1, timing: 'linear' }),
      animationEntry(pool6, { name: 'tsB', duration: 1, timing: 'linear' }),
    ] }],
    strings: pool6.strings,
  };
  const kf6 = [
    { name: 'tsA', frames: [
      { offset: 0, declarations: { 'text-shadow': '5px 6px 7px rgba(255, 0, 0, 0)' } },
      { offset: 1, declarations: { 'text-shadow': '5px 6px 7px rgba(255, 0, 0, 0)' } },
    ] },
    { name: 'tsB', frames: [
      { offset: 0.5, declarations: { 'text-shadow': '10px 20px 30px rgb(0, 0, 255)' } },
    ] },
  ];
  for (const t of [125, 250, 375, 500, 750]) {
    await checkOne({ kernel, doc: doc6, keyframes: kf6, styleRow: makeStyleRow({ animationsRef: 1 }), timeMs: t, flags: 1, prefix: `text-synth t=${t}` });
  }
});

test('animation parity: multi-record composition, endpoint synthesis and missing keyframes', async () => {
  const kernel = await kernelFixture();
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [
      animationEntry(pool, { name: 'a', duration: 1, timing: 'linear' }),
      animationEntry(pool, { name: 'b', duration: 1, timing: 'linear' }),
    ] }],
    strings: pool.strings,
  };
  const keyframes = [
    { name: 'a', frames: [
      { offset: 0, declarations: { opacity: '0.2' } },
      { offset: 1, declarations: { opacity: '0.8' } },
    ] },
    { name: 'b', frames: [
      { offset: 0.5, declarations: { opacity: '1' } },
    ] },
  ];
  for (const t of [0, 100, 250, 500, 750, 1000]) {
    await checkOne({ kernel, doc, keyframes, styleRow: makeStyleRow({ opacity: 0.4, animationsRef: 1 }), timeMs: t, flags: 1, prefix: `compose t=${t}` });
  }

  // Missing keyframes name and animation-name none do not apply.
  const pool2 = makeStringPool();
  const doc2 = {
    animations: [{ entries: [
      animationEntry(pool2, { name: 'missing', duration: 1, timing: 'linear' }),
      animationEntry(pool2, { name: null, duration: 1, timing: 'linear' }),
    ] }],
    strings: pool2.strings,
  };
  for (const t of [0, 500]) {
    await checkOne({ kernel, doc: doc2, keyframes, styleRow: makeStyleRow({ opacity: 0.7, animationsRef: 1 }), timeMs: t, flags: 1, prefix: `missing t=${t}` });
  }

  // Stops without 0%/100% synthesize from the static style.
  const pool3 = makeStringPool();
  const doc3 = {
    animations: [{ entries: [animationEntry(pool3, { name: 'mid', duration: 1, timing: 'linear' })] }],
    strings: pool3.strings,
  };
  const kf3 = [
    { name: 'mid', frames: [
      { offset: 0.5, declarations: { opacity: '0', 'border-radius': '10px' } },
    ] },
  ];
  for (const t of [0, 250, 500, 750, 1000]) {
    await checkOne({ kernel, doc: doc3, keyframes: kf3, styleRow: makeStyleRow({ opacity: 0.6, radius: [8, 8, 8, 8], animationsRef: 1 }), timeMs: t, flags: 1, prefix: `synthesize t=${t}` });
  }
});

test('animation parity: keyframe stop cascade (duplicate offsets, border shorthands, radius %, em units)', async () => {
  const kernel = await kernelFixture();
  // duplicate offset: last declaration wins.
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [animationEntry(pool, { name: 'dup', duration: 1, timing: 'linear' })] }],
    strings: pool.strings,
  };
  const keyframes = [
    { name: 'dup', frames: [
      { offset: 0, declarations: { opacity: '0.2' } },
      { offset: 0, declarations: { opacity: '0.8' } },
      { offset: 1, declarations: { opacity: '0' } },
    ] },
  ];
  for (const t of [0, 500, 1000]) {
    await checkOne({ kernel, doc, keyframes, styleRow: makeStyleRow({ animationsRef: 1 }), timeMs: t, flags: 1, prefix: `dup t=${t}` });
  }

  // border shorthand extraction + em/rem length resolution against fontSize.
  const pool2 = makeStringPool();
  const doc2 = {
    animations: [{ entries: [animationEntry(pool2, { name: 'b', duration: 1, timing: 'linear' })] }],
    strings: pool2.strings,
  };
  const kf2 = [
    { name: 'b', frames: [
      { offset: 0, declarations: { border: '2px solid rgb(255, 0, 0)', 'border-radius': '1em' } },
      { offset: 1, declarations: { border: 'medium dashed rgb(0, 0, 255)', 'border-radius': '0px' } },
    ] },
  ];
  for (const t of [0, 500, 1000]) {
    await checkOne({ kernel, doc: doc2, keyframes: kf2, styleRow: makeStyleRow({ fontSize: 20, animationsRef: 1 }), timeMs: t, flags: 1, prefix: `border-shorthand t=${t}` });
  }

  // percentage radius fails closed (stays static); border-width percentage resolves via percentBase=fontSize.
  const pool3 = makeStringPool();
  const doc3 = {
    animations: [{ entries: [animationEntry(pool3, { name: 'pct', duration: 1, timing: 'linear' })] }],
    strings: pool3.strings,
  };
  const kf3 = [
    { name: 'pct', frames: [
      { offset: 0, declarations: { 'border-radius': '10%', 'border-width': '10%' } },
      { offset: 1, declarations: { 'border-radius': '20px', 'border-width': '20px' } },
    ] },
  ];
  for (const t of [0, 250, 500, 1000]) {
    await checkOne({ kernel, doc: doc3, keyframes: kf3, styleRow: makeStyleRow({ fontSize: 16, radius: [3, 3, 3, 3], animationsRef: 1 }), timeMs: t, flags: 1, prefix: `percent t=${t}` });
  }
});

test('transition parity: start, retarget, settle across frames', async () => {
  const kernel = await kernelFixture();
  const registry = createTransitionRegistry();
  const nodeObj = {};
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [transitionEntry(pool, { property: 'opacity', duration: 0.4, timing: 'linear' })] }],
    strings: pool.strings,
  };
  const bytes = encodeUst1Doc(doc);
  const handle = kernel.newSession();
  try {
    assert.equal(kernel.setSideTablesBytes(handle, bytes), 0);
    const decoded = decodeUst1Doc(bytes);
    const frames = [
      { t: 0, opacity: 1.0 },
      { t: 100, opacity: 0.0 },
      { t: 300, opacity: 0.0 },
      { t: 350, opacity: 1.0 }, // retarget at mid-flight (value 0.375)
      { t: 550, opacity: 1.0 },
      { t: 800, opacity: 1.0 }, // settled at 350+400
      { t: 900, opacity: 1.0 },
    ];
    for (const frame of frames) {
      const row = makeStyleRow({ opacity: frame.opacity, animationsRef: 1 });
      const node = makeNodeRow({ nodeId: 42, styleRow: 0 });
      const res = kernel.sample(handle, frame.t, concatRows([row]), concatRows([node]), 2);
      assert.equal(res.status, 0, `t=${frame.t}`);
      const tables = outputTables(decoded, res.sideWords).tables;
      const actual = decodeSampleRow(res.rows[0], tables);
      const js = runJsVisitWithKeyframes({
        row, tables: decoded.tables, strings: decoded.strings, keyframesByLowerName: {},
        timeMs: frame.t, registry, nodeObj, pseudoKey: '', flags: 2,
      });
      assertSampleMatches(assert, actual, js.final, `transition t=${frame.t}`);
    }
  } finally {
    kernel.freeSession(handle);
  }
});

test('transition parity: multi-property all, aliases, record precedence, delay, discrete rules', async () => {
  const kernel = await kernelFixture();
  const registry = createTransitionRegistry();
  const nodeObj = {};
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [
      transitionEntry(pool, { property: 'all', duration: 0.5, timing: 'linear' }),
      transitionEntry(pool, { property: 'background', duration: 0.25, timing: 'linear' }),
      transitionEntry(pool, { property: 'border-top', duration: 0.5, timing: 'linear' }),
      transitionEntry(pool, { property: 'opacity', duration: 0.2, delay: 0.1, timing: 'linear' }),
      transitionEntry(pool, { property: 'none', duration: 9, timing: 'linear' }),
    ] }],
    transforms: [transformRow([1, 0, 0, 1, 0, 0])],
    shadows: [shadowRow(1, [shadowLayer({ x: 0, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 1] })])],
    strings: pool.strings,
  };
  const bytes = encodeUst1Doc(doc);
  const handle = kernel.newSession();
  try {
    assert.equal(kernel.setSideTablesBytes(handle, bytes), 0);
    const decoded = decodeUst1Doc(bytes);
    const base = {
      opacity: 1,
      transformRef: 1,
      color: [0, 0, 0, 1],
      bgColor: [0, 0, 0, 1],
      borderColor: [0, 0, 0, 1],
      borderWidths: [0, 0, 0, 0],
      borderStyle: 1,
      radius: [0, 0, 0, 0],
      visibility: 0,
      shadowRef: 1,
      animationsRef: 1,
    };
    const next = {
      ...base,
      opacity: 0.2,
      color: [1, 0, 0, 1],
      bgColor: [0, 1, 0, 1],
      borderColor: [0, 0, 1, 1],
      borderWidths: [4, 4, 4, 4],
      borderStyle: 2,
      radius: [8, 8, 8, 8],
      visibility: 1,
    };
    const frames = [
      { t: 0, style: base },
      { t: 100, style: next },
      { t: 200, style: next }, // opacity: elapsed 100-100=0 -> from; background 100/250=0.4; others 100/500=0.2
      { t: 350, style: next }, // opacity 150/200=0.75; background done; borderStyle discrete; visibility
      { t: 500, style: next },
      { t: 700, style: next },
      { t: 900, style: next },
      { t: 950, style: base },
      { t: 1100, style: base },
      { t: 1400, style: base },
      { t: 2000, style: base },
    ];
    for (const frame of frames) {
      const row = makeStyleRow(frame.style);
      const node = makeNodeRow({ nodeId: 7, styleRow: 0 });
      const res = kernel.sample(handle, frame.t, concatRows([row]), concatRows([node]), 2);
      assert.equal(res.status, 0, `t=${frame.t}`);
      const tables = outputTables(decoded, res.sideWords).tables;
      const actual = decodeSampleRow(res.rows[0], tables);
      const js = runJsVisitWithKeyframes({
        row, tables: decoded.tables, strings: decoded.strings, keyframesByLowerName: {},
        timeMs: frame.t, registry, nodeObj, pseudoKey: '', flags: 2,
      });
      assertSampleMatches(assert, actual, js.final, `multi-transition t=${frame.t}`);
    }
  } finally {
    kernel.freeSession(handle);
  }
});

test('transition parity: shadow discrete inset mismatch and visibility rule', async () => {
  const kernel = await kernelFixture();
  const registry = createTransitionRegistry();
  const nodeObj = {};
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [
      transitionEntry(pool, { property: 'box-shadow', duration: 0.4, timing: 'linear' }),
      transitionEntry(pool, { property: 'visibility', duration: 0.4, timing: 'linear' }),
    ] }],
    shadows: [shadowRow(1, [shadowLayer({ x: 0, y: 0, blur: 0, spread: 0, color: [1, 0, 0, 1] })])],
    strings: pool.strings,
  };
  const bytes = encodeUst1Doc(doc);
  const handle = kernel.newSession();
  try {
    assert.equal(kernel.setSideTablesBytes(handle, bytes), 0);
    const decoded = decodeUst1Doc(bytes);
    // Frame 0: baseline shadow/visibility.
    // Frame 1: visibility -> hidden, shadow -> inset blue (inset mismatch -> discrete flip at eased 0.5).
    // Frame 2: visibility -> visible (visible endpoint wins), shadow unchanged (track continues).
    let res = kernel.sample(
      handle, 0,
      concatRows([makeStyleRow({ visibility: 0, shadowRef: 1, animationsRef: 1 })]),
      concatRows([makeNodeRow({ nodeId: 3, styleRow: 0 })]), 2,
    );
    assert.equal(res.status, 0);
    let js = runJsVisitWithKeyframes({
      row: makeStyleRow({ visibility: 0, shadowRef: 1, animationsRef: 1 }),
      tables: decoded.tables, strings: decoded.strings, keyframesByLowerName: {},
      timeMs: 0, registry, nodeObj, pseudoKey: '', flags: 2,
    });
    assertSampleMatches(assert, decodeSampleRow(res.rows[0], outputTables(decoded, res.sideWords).tables), js.final, 'shadowvis t=0');

    // Need a doc whose static shadow row has inset=false; the changed row uses
    // a different row with inset=true (row 2 appended to the side-table doc).
    const pool2 = makeStringPool();
    const doc2 = {
      animations: [{ entries: [
        transitionEntry(pool2, { property: 'box-shadow', duration: 0.4, timing: 'linear' }),
        transitionEntry(pool2, { property: 'visibility', duration: 0.4, timing: 'linear' }),
      ] }],
      shadows: [
        shadowRow(1, [shadowLayer({ x: 0, y: 0, blur: 0, spread: 0, color: [1, 0, 0, 1], inset: false })]),
        shadowRow(1, [shadowLayer({ x: 0, y: 0, blur: 0, spread: 0, color: [0, 0, 1, 1], inset: true })]),
      ],
      strings: pool2.strings,
    };
    const bytes2 = encodeUst1Doc(doc2);
    const handle2 = kernel.newSession();
    const registry2 = createTransitionRegistry();
    const nodeObj2 = {};
    try {
      assert.equal(kernel.setSideTablesBytes(handle2, bytes2), 0);
      const decoded2 = decodeUst1Doc(bytes2);
      const rowA = makeStyleRow({ visibility: 0, shadowRef: 1, animationsRef: 1 });
      const rowB = makeStyleRow({ visibility: 1, shadowRef: 2, animationsRef: 1 });
      const rowC = makeStyleRow({ visibility: 0, shadowRef: 2, animationsRef: 1 });
      const frames = [
        { t: 0, row: rowA },
        { t: 100, row: rowB },
        { t: 150, row: rowB },
        { t: 250, row: rowB },
        { t: 350, row: rowC },
        { t: 600, row: rowC },
      ];
      for (const frame of frames) {
        const res2 = kernel.sample(handle2, frame.t, concatRows([frame.row]), concatRows([makeNodeRow({ nodeId: 5, styleRow: 0 })]), 2);
        assert.equal(res2.status, 0, `t=${frame.t}`);
        const tables2 = outputTables(decoded2, res2.sideWords).tables;
        const js2 = runJsVisitWithKeyframes({
          row: frame.row, tables: decoded2.tables, strings: decoded2.strings, keyframesByLowerName: {},
          timeMs: frame.t, registry: registry2, nodeObj: nodeObj2, pseudoKey: '', flags: 2,
        });
        assertSampleMatches(assert, decodeSampleRow(res2.rows[0], tables2), js2.final, `shadowvis2 t=${frame.t}`);
      }
    } finally {
      kernel.freeSession(handle2);
    }
  } finally {
    kernel.freeSession(handle);
  }
});

test('transition parity: pseudo keys, prune by node_id and animation/transition composition', async () => {
  const kernel = await kernelFixture();
  const registry = createTransitionRegistry();
  const nodeObjects = new Map();
  const nodeObj = (id) => {
    if (!nodeObjects.has(id)) nodeObjects.set(id, { id });
    return nodeObjects.get(id);
  };
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [
      animationEntry(pool, { name: 'fade', duration: 1, timing: 'linear' }),
      transitionEntry(pool, { property: 'opacity', duration: 0.4, timing: 'linear' }),
    ] }],
    strings: pool.strings,
  };
  const keyframes = [
    { name: 'fade', frames: [
      { offset: 0, declarations: { opacity: '0.5' } },
      { offset: 1, declarations: { opacity: '0.5' } },
    ] },
  ];
  const bytes = encodeUst1Doc(doc);
  const handle = kernel.newSession();
  try {
    assert.equal(kernel.setSideTablesBytes(handle, bytes), 0);
    assert.equal(kernel.setKeyframes(handle, encodeKey1({ keyframes })), 0);
    const decoded = decodeUst1Doc(bytes);
    const kfMap = keyframesForJs(keyframes);
    // Node 1 (element + ::before), node 2 (only in first frames).
    const frames = [
      { t: 0, nodes: [
        { nodeId: 1, pseudo: 0, row: makeStyleRow({ opacity: 0.8, animationsRef: 1 }) },
        { nodeId: 1, pseudo: 1, row: makeStyleRow({ opacity: 0.3, animationsRef: 1 }) },
        { nodeId: 2, pseudo: 0, row: makeStyleRow({ opacity: 0.6, animationsRef: 1 }) },
      ] },
      { t: 100, nodes: [
        { nodeId: 1, pseudo: 0, row: makeStyleRow({ opacity: 0.2, animationsRef: 1 }) },
        { nodeId: 1, pseudo: 1, row: makeStyleRow({ opacity: 0.9, animationsRef: 1 }) },
        { nodeId: 2, pseudo: 0, row: makeStyleRow({ opacity: 0.1, animationsRef: 1 }) },
      ] },
      { t: 300, nodes: [
        { nodeId: 1, pseudo: 0, row: makeStyleRow({ opacity: 0.2, animationsRef: 1 }) },
        { nodeId: 1, pseudo: 1, row: makeStyleRow({ opacity: 0.9, animationsRef: 1 }) },
      ] },
      { t: 500, nodes: [
        { nodeId: 1, pseudo: 0, row: makeStyleRow({ opacity: 0.2, animationsRef: 1 }) },
        { nodeId: 1, pseudo: 1, row: makeStyleRow({ opacity: 0.9, animationsRef: 1 }) },
        { nodeId: 2, pseudo: 0, row: makeStyleRow({ opacity: 0.6, animationsRef: 1 }) },
      ] },
    ];
    for (const frame of frames) {
      const styles = concatRows(frame.nodes.map((n) => n.row));
      const nodes = concatRows(frame.nodes.map((n, idx) => makeNodeRow({ nodeId: n.nodeId, pseudo: n.pseudo, styleRow: idx })));
      const res = kernel.sample(handle, frame.t, styles, nodes, 3);
      assert.equal(res.status, 0, `t=${frame.t}`);
      assert.equal(res.rows.length, frame.nodes.length);
      const tables = outputTables(decoded, res.sideWords).tables;
      const seen = new Set();
      for (let i = 0; i < frame.nodes.length; i += 1) {
        const n = frame.nodes[i];
        const obj = nodeObj(n.nodeId);
        seen.add(obj);
        const js = runJsVisitWithKeyframes({
          row: n.row, tables: decoded.tables, strings: decoded.strings, keyframesByLowerName: kfMap,
          timeMs: frame.t, registry, nodeObj: obj,
          pseudoKey: n.pseudo === 1 ? '::before' : '', flags: 3,
        });
        assertSampleMatches(assert, decodeSampleRow(res.rows[i], tables), js.final, `pseudo/prune node=${n.nodeId}/${n.pseudo} t=${frame.t}`);
      }
      registry.pruneUnvisited(seen);
    }
  } finally {
    kernel.freeSession(handle);
  }
});

test('output side tables: transform/shadow overrides produce a valid non-canonical UST1 stream; empty when untouched', async () => {
  const kernel = await kernelFixture();
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [animationEntry(pool, { name: 'mv', duration: 1, timing: 'linear' })] }],
    transforms: [transformRow([1, 0, 0, 1, 10, 20])],
    shadows: [shadowRow(1, [shadowLayer({ x: 1, y: 2, blur: 3, spread: 0, color: [0, 0, 0, 0.5] })])],
    strings: pool.strings,
  };
  const keyframes = [
    { name: 'mv', frames: [
      { offset: 0, declarations: { transform: 'translateX(0px)', 'box-shadow': '0px 0px 0px rgb(255, 0, 0)' } },
      { offset: 1, declarations: { transform: 'translateX(40px)', 'box-shadow': '4px 4px 4px rgb(0, 0, 255)' } },
    ] },
  ];
  const { res, decoded } = await checkOne({
    kernel, doc, keyframes,
    styleRow: makeStyleRow({ transformRef: 1, shadowRef: 1, animationsRef: 1 }),
    timeMs: 500, flags: 1, prefix: 'side-output',
  });
  assert.ok(res.sideWords.length > 0, 'side table words expected when transform/shadow overridden');
  const bytes = new Uint8Array(res.sideWords.length * 4);
  new Uint8Array(bytes.buffer).set(new Uint8Array(res.sideWords.buffer, res.sideWords.byteOffset, bytes.length));
  const outDecoded = decodeUst1Doc(bytes);
  assert.equal((outDecoded.header.flags & 1) >>> 0, 0, 'output stream must stay non-canonical');
  assert.equal(outDecoded.header.stringCount, decoded.header.stringCount, 'string pool preserved');
  assert.equal(outDecoded.tables.animations.length, decoded.tables.animations.length, 'animations rows preserved');
  // Output row points into the output tables.
  assert.ok(res.rows[0][110] > decoded.tables.transforms.length, 'new transform row appended');
  assert.ok(res.rows[0][109] > 0);

  // No shadow/transform override -> zero-length side table output.
  const pool2 = makeStringPool();
  const doc2 = {
    animations: [{ entries: [animationEntry(pool2, { name: 'op', duration: 1, timing: 'linear' })] }],
    transforms: [transformRow([1, 0, 0, 1, 10, 20])],
    strings: pool2.strings,
  };
  const kf2 = [
    { name: 'op', frames: [
      { offset: 0, declarations: { opacity: '0' } },
      { offset: 1, declarations: { opacity: '1' } },
    ] },
  ];
  const { res: res2 } = await checkOne({
    kernel, doc: doc2, keyframes: kf2,
    styleRow: makeStyleRow({ opacity: 1, transformRef: 1, animationsRef: 1 }),
    timeMs: 500, flags: 1, prefix: 'no-side-output',
  });
  assert.equal(res2.sideWords.length, 0, 'no side-table output expected when only paint words change');
});

test('flags and pass-through: disabled flags leave rows identical; rev1 rows pass through', async () => {
  const kernel = await kernelFixture();
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [animationEntry(pool, { name: 'a', duration: 1, timing: 'linear' })] }],
    strings: pool.strings,
  };
  const keyframes = [
    { name: 'a', frames: [
      { offset: 0, declarations: { opacity: '0' } },
      { offset: 1, declarations: { opacity: '1' } },
    ] },
  ];
  const bytes = encodeUst1Doc(doc);
  const handle = kernel.newSession();
  try {
    assert.equal(kernel.setSideTablesBytes(handle, bytes), 0);
    assert.equal(kernel.setKeyframes(handle, encodeKey1({ keyframes })), 0);
    const row = makeStyleRow({ opacity: 0.7, animationsRef: 1 });
    // flags=0: no sampling at all, output row byte-identical.
    let res = kernel.sample(handle, 500, concatRows([row]), concatRows([makeNodeRow({ nodeId: 1 })]), 0);
    assert.equal(res.status, 0);
    assert.deepEqual(Array.from(res.rows[0]), Array.from(row));
    // flags=1: animation applies (linear 0%:0 -> 100%:1 at 500ms -> opacity 0.5).
    res = kernel.sample(handle, 500, concatRows([row]), concatRows([makeNodeRow({ nodeId: 1 })]), 1);
    assert.equal(res.status, 0);
    const decodedDoc = decodeUst1Doc(bytes);
    const sampled = decodeSampleRow(res.rows[0], outputTables(decodedDoc, res.sideWords).tables);
    assert.ok(Math.abs(sampled.opacity - 0.5) < 1e-6);
    // rev1 row passthrough with flags=0 (words 120..125 allowed; 126/127 zero).
    const rev1 = makeStyleRow({ schemaRev: 1, opacity: 0.5 });
    rev1[120] = 3;
    rev1[124] = 2;
    res = kernel.sample(handle, 0, concatRows([rev1]), concatRows([makeNodeRow({ nodeId: 2 })]), 0);
    assert.equal(res.status, 0);
    assert.deepEqual(Array.from(res.rows[0]), Array.from(rev1));
    // node with no animation ref passes through even with flags=3.
    const plain = makeStyleRow({ opacity: 0.4, animationsRef: 0 });
    res = kernel.sample(handle, 123, concatRows([plain]), concatRows([makeNodeRow({ nodeId: 3 })]), 3);
    assert.equal(res.status, 0);
    assert.deepEqual(Array.from(res.rows[0]), Array.from(plain));
  } finally {
    kernel.freeSession(handle);
  }
});

test('rev1 transformPctFlags (word 125) cleared on transform override; output strict-decodes', async () => {
  const kernel = await kernelFixture();
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [animationEntry(pool, { name: 'mv', duration: 1, timing: 'linear' })] }],
    transforms: [transformRow([1, 0, 0, 1, 10, 0], { x: 10 })],
    strings: pool.strings,
  };
  const keyframes = [
    { name: 'mv', frames: [
      { offset: 0, declarations: { transform: 'translateX(0px)' } },
      { offset: 1, declarations: { transform: 'translateX(40px)' } },
    ] },
  ];
  const row = makeStyleRow({
    schemaRev: 1, transformRef: 1, animationsRef: 1,
    transformPctFlags: STYLE_V2_REV1_TRANSFORM_PCT.translateX,
  });
  // Input row agrees with its pct transform row and production-decodes.
  assert.doesNotThrow(() => decodeStyleRecordV2Strict(row, { expectedTransformPctFlags: 1 }));
  const bytes = encodeUst1Doc(doc);
  const handle = kernel.newSession();
  try {
    assert.equal(kernel.setSideTablesBytes(handle, bytes), 0);
    assert.equal(kernel.setKeyframes(handle, encodeKey1({ keyframes })), 0);
    const res = kernel.sample(handle, 500, concatRows([row]), concatRows([makeNodeRow({ nodeId: 1 })]), 1);
    assert.equal(res.status, 0);
    const decoded = decodeUst1Doc(bytes);
    const outTables = outputTables(decoded, res.sideWords).tables;
    const outRow = res.rows[0];
    assert.equal(outRow[110], 2, 'transform row appended');
    const appended = outTables.transforms[1];
    assert.equal(appended.translatePercentX || 0, 0);
    assert.equal(outRow[125], 0, 'rev1 word 125 follows the pct-0 row');
    // Production strict decoder accepts the output row with expected flags 0.
    const strict = decodeStyleRecordV2Strict(outRow, { expectedTransformPctFlags: 0 });
    assert.equal(strict.transformPctFlags, 0);
    assertStrictDecode(assert, outRow, outTables, 'rev1 animation override');
    const sampled = decodeSampleRow(outRow, outTables);
    assert.ok(Math.abs(sampled.transform[4] - 20) < 1e-4, `tx ${sampled.transform[4]}`);
  } finally {
    kernel.freeSession(handle);
  }

  // Transition transform override path (flags=2, rev1 rows).
  const pool2 = makeStringPool();
  const originExtras = {
    originX: { unit: 1, value: 12 },
    originY: { unit: 1, value: 8 },
    originZ: { unit: 1, value: 2 },
    perspective: { unit: 1, value: 100 },
  };
  const doc2 = {
    animations: [{ entries: [transitionEntry(pool2, { property: 'transform', duration: 0.4, timing: 'linear' })] }],
    transforms: [
      transformRow([1, 0, 0, 1, 0, 0], { x: 10 }, originExtras),
      transformRow([1, 0, 0, 1, 40, 0], {}, originExtras),
    ],
    strings: pool2.strings,
  };
  const bytes2 = encodeUst1Doc(doc2);
  const handle2 = kernel.newSession();
  try {
    assert.equal(kernel.setSideTablesBytes(handle2, bytes2), 0);
    const decoded2 = decodeUst1Doc(bytes2);
    const rowA = makeStyleRow({
      schemaRev: 1, transformRef: 1, animationsRef: 1,
      transformPctFlags: STYLE_V2_REV1_TRANSFORM_PCT.translateX,
    });
    const rowB = makeStyleRow({ schemaRev: 1, transformRef: 2, animationsRef: 1, transformPctFlags: 0 });
    const node = concatRows([makeNodeRow({ nodeId: 5 })]);
    let res = kernel.sample(handle2, 0, concatRows([rowA]), node, 2);
    assert.equal(res.status, 0);
    assert.equal(res.rows[0][125], 1, 'baseline row keeps its matching pct flags');
    assertStrictDecode(assert, res.rows[0], decoded2.tables, 'rev1 transition baseline');
    res = kernel.sample(handle2, 100, concatRows([rowB]), node, 2); // track starts (from identity)
    assert.equal(res.status, 0);
    res = kernel.sample(handle2, 300, concatRows([rowB]), node, 2); // elapsed 200/400 -> tx 20
    assert.equal(res.status, 0);
    const outTables2 = outputTables(decoded2, res.sideWords).tables;
    const outRow2 = res.rows[0];
    assert.ok(outRow2[110] > 2, `transition override appends a pct-0 transform row (ref ${outRow2[110]})`);
    assert.equal(outRow2[125], 0, 'rev1 word 125 follows the pct-0 row');
    const appended2 = outTables2.transforms[outRow2[110] - 1];
    assert.equal(appended2.translatePercentX || 0, 0);
    assert.ok(Math.abs(appended2.matrix[4] - 20) < 1e-4, `tx ${appended2.matrix[4]}`);
    assert.deepEqual(appended2.originX, { value: 12, unit: 1 });
    assert.deepEqual(appended2.originY, { value: 8, unit: 1 });
    assert.deepEqual(appended2.originZ, { value: 2, unit: 1 });
    assert.deepEqual(appended2.perspective, { value: 100, unit: 1 });
    assertStrictDecode(assert, outRow2, outTables2, 'rev1 transition override');
    const strict2 = decodeStyleRecordV2Strict(outRow2, { expectedTransformPctFlags: 0 });
    assert.equal(strict2.transformPctFlags, 0);
  } finally {
    kernel.freeSession(handle2);
  }
});

test('appended transform row preserves static transform-origin/perspective; reuse compares them', async () => {
  const kernel = await kernelFixture();
  const originA = {
    originX: { unit: 1, value: 10 },
    originY: { unit: 1, value: 20 },
    originZ: { unit: 1, value: 3 },
    perspective: { unit: 1, value: 100 },
  };
  const originB = {
    originX: { unit: 1, value: 99 },
    originY: { unit: 1, value: 20 },
    originZ: { unit: 1, value: 3 },
    perspective: { unit: 1, value: 100 },
  };
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [animationEntry(pool, { name: 'mv', duration: 1, timing: 'linear' })] }],
    transforms: [
      transformRow([1, 0, 0, 1, 4, 0], { x: 10 }, originA),
      transformRow([1, 0, 0, 1, 20, 0], {}, originA),
      transformRow([1, 0, 0, 1, 20, 0], {}, originB),
    ],
    strings: pool.strings,
  };
  const keyframes = [
    { name: 'mv', frames: [
      { offset: 0, declarations: { transform: 'translateX(0px)' } },
      { offset: 1, declarations: { transform: 'translateX(40px)' } },
    ] },
  ];
  const row = makeStyleRow({
    schemaRev: 1, transformRef: 1, animationsRef: 1,
    transformPctFlags: STYLE_V2_REV1_TRANSFORM_PCT.translateX,
  });
  const bytes = encodeUst1Doc(doc);
  const handle = kernel.newSession();
  try {
    assert.equal(kernel.setSideTablesBytes(handle, bytes), 0);
    assert.equal(kernel.setKeyframes(handle, encodeKey1({ keyframes })), 0);
    const res = kernel.sample(handle, 500, concatRows([row]), concatRows([makeNodeRow({ nodeId: 1 })]), 1);
    assert.equal(res.status, 0);
    const decoded = decodeUst1Doc(bytes);
    const outTables = outputTables(decoded, res.sideWords).tables;
    const outRow = res.rows[0];
    // Candidate matrix tx=20 with origin A equals row 2; a candidate that
    // ignored origin would not match row 2 (origin A) or row 3 (origin B).
    assert.equal(outRow[110], 2, 'reused transform row with the same origin');
    const reused = outTables.transforms[1];
    assert.equal(reused.translatePercentX || 0, 0);
    assert.ok(Math.abs(reused.matrix[4] - 20) < 1e-4);
    assert.deepEqual(reused.originX, { value: 10, unit: 1 });
    assert.deepEqual(reused.originY, { value: 20, unit: 1 });
    assert.deepEqual(reused.originZ, { value: 3, unit: 1 });
    assert.deepEqual(reused.perspective, { value: 100, unit: 1 });
    assert.equal(outRow[125], 0);
    assertStrictDecode(assert, outRow, outTables, 'origin reuse');
  } finally {
    kernel.freeSession(handle);
  }
});
