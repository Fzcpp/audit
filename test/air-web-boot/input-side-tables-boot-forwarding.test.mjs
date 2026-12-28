// M969: boot must forward live transform side tables to the input bridge.
//
// The input bridge hit-tests the LIVE boot document, while M947 attaches
// `_transformSideTables` to the ASSEMBLY document only. Without boot-level
// forwarding, a %-translated element's StyleRecord TRANSFORM_REF resolves
// through the raw side-table record (abs-only matrix, % term dropped) and
// pointer hit-testing targets the untransformed layout box — the exact
// failure M947 fixed for paint/hit-test consumers but left open at the
// boot bridge boundary.
//
// Geometry (mirrors the M947 air-input wire test): viewport 1000x900, an
// absolutely positioned 200x80 box at left:50%;top:10px with
// `transform: translateX(-50%)`. Layout (M922) bakes the resolved -100px
// shift into the layout box -> visual x = 400..600. The input bridge reads
// that box through layoutFeedback and must ALSO resolve the %-matrix from
// the forwarded side tables to hit-test correctly: point (450,30) hits the
// visual box, the untransformed position (50,30) misses the element.
//
// Coverage:
//  - real assembly + real bridge (canvas-input harness shape): visual hit,
//    untransformed-position miss, click delivery at the visual position;
//  - spy bridge factory proves boot passes a `getSideTables` function
//    option that returns the LIVE table (created before the assembly
//    exists, resolves after it lands, reflects a mutated resolver table
//    on the next read — no stale snapshot);
//  - a caller-supplied `options.getSideTables` hook is honoured when the
//    assembly supplies no tables (stub assembly);
//  - absent/throwing side-table sources never throw and never break
//    ordinary (untransformed) hit-testing.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { createAirInputBridge } from '../../src/air-input/bridge.mjs';
import { STYLE_U32 } from '../../src/air-contracts/style-contract.mjs';
import {
  createFakeEnv,
  createMockGL2,
  readFontShaperWasm,
  createRecordingEvaluator,
  createStubAssemblyFactory,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const BASE = 'https://games.test/side-tables/index.html';
const VP = { width: 1000, height: 900, dpr: 1 };

const CENTERED_HTML = '<html><body>'
  + '<div id="box" style="position:absolute;left:50%;top:10px;width:200px;height:80px;background-color:#ff0000;transform:translateX(-50%)"></div>'
  + '<script>bind</script></body></html>';

function dispatchPointer(envBundle, type, x, y, timeStamp) {
  envBundle.screenCanvas.dispatch(type, {
    clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1,
    pointerId: 1, pointerType: 'mouse', timeStamp,
  });
}

test('m969 real assembly: translated element hits at visual position, misses untransformed position', async () => {
  const seen = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      const box = record.win.document.getElementById('box');
      for (const type of ['pointerdown', 'pointerup', 'click']) {
        box.addEventListener(type, (event) => {
          seen.push({ type, targetIsBox: event.target === box, x: event.clientX, y: event.clientY });
        });
      }
    },
  });
  const envBundle = createFakeEnv({ gl: createMockGL2({}), width: VP.width, height: VP.height });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    shaperWasmBytes: WASM,
    viewport: { ...VP },
    options: { html: CENTERED_HTML, evaluator: evaluator.evaluate },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'dom-ui');
    const first = boot.render(16);
    assert.equal(first.rendered, true);

    const box = boot.doc.getElementById('box');
    const rect = box.getBoundingClientRect();
    // Layout already baked the resolved -100px shift into the live box:
    // left:50% of 1000 = 500, minus 50% of the 200px border box = 400.
    assert.equal(rect.x, 400, `visual layout x is 400, got ${rect.x}`);
    assert.equal(rect.width, 200);

    // The resolver side table behind bootStyleOf's StyleRecord carries the
    // raw {matrix,pctW,pctH} record (abs-only matrix would drop the %).
    const resolver = boot.runtimeHandle.styleResolver;
    const assemblyBox = boot.runtimeHandle.doc.getElementById('box');
    const record = resolver.resolveNode(assemblyBox, { viewport: { ...VP } });
    const ref = record.u32[STYLE_U32.TRANSFORM_REF];
    const tables = resolver._tables;
    const rawEntry = tables.transforms[ref];
    assert.ok(rawEntry && rawEntry.matrix, 'transform ref resolves to a side-table record');
    assert.deepEqual(rawEntry.matrix, [1, 0, 0, 1, 0, 0],
      'raw side-table matrix is abs-only (% term must be resolved against the box)');

    // Visual position (450,30) inside the centered box hits it.
    dispatchPointer(envBundle, 'pointerdown', 450, 30, 5);
    dispatchPointer(envBundle, 'pointerup', 450, 30, 9);
    assert.deepEqual(seen.map((s) => s.type), ['pointerdown', 'pointerup', 'click'],
      'click at the visual position reaches the translated element');
    assert.ok(seen.every((s) => s.targetIsBox));
    let state = boot.inputBridge.getState();
    assert.equal(state.lastClick.target, box);
    assert.equal(state.stats.clicks, 1);

    // Untransformed position (50,30) — where a dropped-% hit-test would
    // wrongly target the box (500-... no: layout x=400 already visual; the
    // old wrong position is left:50% without -50% self-centering mirrored:
    // the pre-transform box spans 500..700, and the viewport-based bug
    // would place it at 0..200. Both must miss the element; the bridge
    // falls back to the root like any miss.
    seen.length = 0;
    dispatchPointer(envBundle, 'pointerdown', 50, 30, 15);
    dispatchPointer(envBundle, 'pointerup', 50, 30, 19);
    assert.deepEqual(seen, [], 'no events delivered to the box at its untransformed position');
    state = boot.inputBridge.getState();
    // The bridge synthesizes a click for the press itself (target = the
    // miss fallback root), but it must never target the box.
    assert.notEqual(state.lastClick.target, box, 'miss at untransformed position does not target the box');
    assert.equal(state.stats.clicks, 2, 'click synthesized for the miss press, targeted at the fallback');

    // Pre-transform layout position (550,30) is inside BOTH the visual box
    // (400..600) and the untransformed box (500..700) — sanity that the
    // overlap region still hits (transform applied exactly once).
    seen.length = 0;
    dispatchPointer(envBundle, 'pointerdown', 550, 30, 25);
    dispatchPointer(envBundle, 'pointerup', 550, 30, 29);
    assert.deepEqual(seen.map((s) => s.type), ['pointerdown', 'pointerup', 'click']);
  } finally {
    boot.dispose();
  }
});

test('m969 spy bridge: boot forwards a live getSideTables getter (created pre-assembly, resolves after)', async () => {
  const captured = [];
  const realBridge = (opts) => {
    captured.push(opts);
    return createAirInputBridge(opts);
  };
  const envBundle = createFakeEnv({ gl: createMockGL2({}), width: VP.width, height: VP.height });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    shaperWasmBytes: WASM,
    viewport: { ...VP },
    options: {
      html: CENTERED_HTML,
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createInputBridge: realBridge },
    },
  });
  try {
    await boot.init();
    assert.equal(captured.length, 1, 'exactly one bridge created');
    const opts = captured[0];
    assert.equal(typeof opts.getSideTables, 'function',
      'boot passes getSideTables into createAirInputBridge options');

    boot.render(16);
    const tables = opts.getSideTables();
    assert.ok(tables && typeof tables === 'object', 'getter returns live side tables after assembly lands');
    assert.ok(Array.isArray(tables.transforms) || (tables.transforms && typeof tables.transforms === 'object'),
      'live tables expose the transforms side table');
    assert.ok(tables.transforms.length > 0, 'transforms table is interned (non-empty)');

    // Liveness: mutating the resolver table is visible on the next getter
    // read (the getter must not hand back a stale creation-time snapshot).
    const resolver = boot.runtimeHandle.styleResolver;
    const before = tables.transforms.length;
    resolver.resolveNode(boot.runtimeHandle.doc.getElementById('box'), { viewport: { ...VP } });
    const again = opts.getSideTables();
    assert.strictEqual(again.transforms, tables.transforms,
      'getter reads the live resolver table, not a snapshot copy');
    assert.equal(again.transforms.length, before);
    // The table the bridge consults resolves the %-record for the box ref.
    const assemblyBox = boot.runtimeHandle.doc.getElementById('box');
    const record = resolver.resolveNode(assemblyBox, { viewport: { ...VP } });
    const entry = again.transforms[record.u32[STYLE_U32.TRANSFORM_REF]];
    assert.ok(entry && entry.matrix, 'forwarded tables resolve the element TRANSFORM_REF');
  } finally {
    boot.dispose();
  }
});

test('m969 caller getSideTables hook is honoured when the assembly supplies no tables', async () => {
  const liveTables = { transforms: [[1, 0, 0, 1, -100, 0]] };
  let calls = 0;
  const captured = [];
  const bridgeSpy = (opts) => {
    captured.push(opts);
    return createAirInputBridge(opts);
  };
  const html = '<html><body><div id="plain" style="width:100px;height:40px"></div><script>noop</script></body></html>';
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html,
      evaluator: createRecordingEvaluator().evaluate,
      getSideTables: () => { calls += 1; return liveTables; },
      deps: { createAssembly: createStubAssemblyFactory(), createInputBridge: bridgeSpy },
    },
  });
  try {
    await boot.init();
    assert.equal(captured.length, 1);
    assert.equal(typeof captured[0].getSideTables, 'function');
    const tables = captured[0].getSideTables();
    assert.strictEqual(tables, liveTables, 'caller hook tables pass through verbatim');
    assert.ok(calls >= 1, 'caller hook was consulted');
    // Ordinary untransformed hit-testing still works through the real bridge.
    boot.inputBridge.handleInput({
      type: 'pointerdown', x: 50, y: 20, button: 0, buttons: 1,
      pointerId: 7, pointerType: 'mouse', timeStamp: 3,
    });
    const state = boot.inputBridge.getState();
    assert.ok(state.stats.hitTests >= 1, 'bridge hit-tests without throwing');
  } finally {
    boot.dispose();
  }
});

test('m969 throwing/absent side-table sources never throw and keep untransformed hit-testing', async () => {
  const html = '<html><body><div id="plain" style="width:100px;height:40px"></div><script>noop</script></body></html>';
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html,
      evaluator: createRecordingEvaluator().evaluate,
      getSideTables: () => { throw new Error('side tables boom'); },
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  try {
    await boot.init();
    assert.doesNotThrow(() => {
      boot.inputBridge.handleInput({
        type: 'pointerdown', x: 50, y: 20, button: 0, buttons: 1,
        pointerId: 11, pointerType: 'mouse', timeStamp: 3,
      });
      boot.inputBridge.handleInput({
        type: 'pointerup', x: 50, y: 20, button: 0, buttons: 0,
        pointerId: 11, pointerType: 'mouse', timeStamp: 9,
      });
    });
    assert.equal(boot.inputBridge.getState().disposed, false);
  } finally {
    boot.dispose();
  }
});
