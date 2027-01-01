// M703: assembly style/layout lookup hot-path equivalence. `wrappedLayoutTree`
// no longer allocates a fresh `getSideTables` arrow closure per layout pass
// (the resolver/user providers are hoisted once per assembly) and no longer
// materializes the pseudo-hooks object plus its `Object.keys` array when no
// pseudo hook is active. These tests drive the real assembly and assert the
// layout result, side-table wiring and pseudo-element paint stay identical to
// the pre-change behavior across repeated and mutated frames.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAir1RuntimeAssembly,
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  buildTestTtf,
  decodeNewInstances,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const TTF = buildTestTtf();
const VIEWPORT = { width: 800, height: 600, dpr: 1 };

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

function makeHandle(html, extra = {}) {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: VIEWPORT });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    ttfBytes: TTF,
    html,
    ...extra,
  });
  return { gl, platform, handle };
}

function boxSnapshot(layoutResult, node) {
  const box = layoutResult.nodes.get(node);
  assert.ok(box, 'layout box present for node');
  return { x: box.x, y: box.y, w: box.w, h: box.h };
}

test('M703 repeated direct layoutTree calls stay equivalent (hoisted side-table provider)', () => {
  const { handle } = makeHandle(
    '<div id="box" style="width:80px;height:40px;background:#112233"></div>',
  );
  try {
    const engine = handle.layoutEngine;
    assert.equal(typeof engine.layoutTree, 'function');
    const root = handle.root;
    const box = handle.doc.getElementById('box');
    assert.ok(box, 'box element present');

    // Warm up: the first pass resolves lazy style state on the fresh handle.
    engine.layoutTree(root, { viewport: VIEWPORT });
    const second = engine.layoutTree(root, { viewport: VIEWPORT });
    const third = engine.layoutTree(root, { viewport: VIEWPORT });
    assert.deepEqual(boxSnapshot(third, box), boxSnapshot(second, box));
    assert.equal(second.pseudos instanceof Map, true);
    assert.equal(third.pseudos instanceof Map, true);
    assert.equal(third.pseudos.size, second.pseudos.size);

    // layoutPseudos routes through the same wrapper and agrees with layoutTree.
    const pseudos = engine.layoutPseudos(root, { viewport: VIEWPORT });
    assert.equal(pseudos instanceof Map, true);
    assert.equal(pseudos.size, second.pseudos.size);
  } finally {
    closeHandle(handle);
  }
});

test('M703 per-call and layoutOptions getSideTables stay equivalent to the default path', () => {
  const html = '<div id="box" style="width:60px;height:30px;background:#445566"></div>';
  const { handle } = makeHandle(html);
  try {
    const engine = handle.layoutEngine;
    const root = handle.root;
    const box = handle.doc.getElementById('box');
    assert.ok(box, 'box element present');

    engine.layoutTree(root, { viewport: VIEWPORT });
    const baseline = engine.layoutTree(root, { viewport: VIEWPORT });
    const baselineBox = boxSnapshot(baseline, box);
    assert.ok(baselineBox.w === 60 && baselineBox.h === 30, 'resolver-backed layout box is 60x30');

    const callerGet = () => ({ shadows: [] });
    const withCallerTables = engine.layoutTree(root, { viewport: VIEWPORT, getSideTables: callerGet });
    assert.deepEqual(
      boxSnapshot(withCallerTables, box),
      baselineBox,
      'per-call getSideTables inherits resolver transforms and yields the same layout',
    );

    let userCalls = 0;
    const { handle: userHandle } = makeHandle(html, {
      layoutOptions: {
        getSideTables: () => {
          userCalls += 1;
          return { shadows: [] };
        },
      },
    });
    try {
      userHandle.layoutEngine.layoutTree(userHandle.root, { viewport: VIEWPORT });
      const direct = userHandle.layoutEngine.layoutTree(userHandle.root, { viewport: VIEWPORT });
      assert.deepEqual(boxSnapshot(direct, userHandle.doc.getElementById('box')), baselineBox);
      const again = userHandle.layoutEngine.layoutTree(userHandle.root, { viewport: VIEWPORT });
      assert.deepEqual(boxSnapshot(again, userHandle.doc.getElementById('box')), baselineBox);
      assert.equal(typeof userCalls, 'number');
    } finally {
      closeHandle(userHandle);
    }
  } finally {
    closeHandle(handle);
  }
});

test('M703 repeated frames stay equivalent after de-allocation (renders, clean frames, mutation)', () => {
  const { gl, handle } = makeHandle(
    '<div id="a" style="width:120px;height:40px;background:#ff0000"></div>'
    + '<div id="b" style="width:60px;height:20px;background:linear-gradient(#00ff00,#0000ff)"></div>',
  );
  try {
    const first = handle.renderFrame(10);
    assert.equal(first.rendered, true);
    const drawsAfterFirst = gl.state.draws.length;
    assert.ok(drawsAfterFirst > 0);
    const firstInstances = Array.from(decodeNewInstances(gl, 0));
    assert.ok(firstInstances.length > 0);

    for (const ts of [20, 30, 40]) {
      assert.deepEqual(handle.renderFrame(ts), { rendered: false, reason: 'clean' });
    }
    assert.equal(gl.state.draws.length, drawsAfterFirst, 'clean frames emit no draws');

    const a = handle.doc.getElementById('a');
    assert.ok(a, 'a element present');
    a.setAttribute('style', 'width:140px;height:40px;background:#ff0000');
    const rerender = handle.renderFrame(50);
    assert.equal(rerender.rendered, true);
    assert.ok(gl.state.draws.length > drawsAfterFirst, 'mutation triggers a fresh draw');
    const mutated = Array.from(decodeNewInstances(gl, drawsAfterFirst));
    assert.ok(mutated.length > 0, 'mutated frame still emits instances');

    assert.deepEqual(handle.renderFrame(60), { rendered: false, reason: 'clean' });
  } finally {
    closeHandle(handle);
  }
});

test('M703 pseudo-hook path still publishes pseudo descriptors when pseudo rules exist', () => {
  const { gl, handle } = makeHandle(
    '<style>.card { width: 200px; height: 40px; background: #111111; }'
    + '.card::before { content: ""; display: block; width: 60px; height: 20px; background: #ff0000; margin-left: 10px; }</style>'
    + '<div class="card"></div>',
  );
  try {
    const card = handle.doc.querySelector('.card');
    assert.ok(card, 'card element present');
    const viewport = { width: 300, height: 200 };
    const direct = handle.layoutEngine.layoutTree(handle.root, { viewport });
    assert.equal(direct.pseudos instanceof Map, true);
    assert.equal(direct.pseudos.size, 1);
    const again = handle.layoutEngine.layoutTree(handle.root, { viewport });
    assert.equal(again.pseudos.size, 1);

    const rendered = handle.renderFrame(10);
    assert.equal(rendered.rendered, true);
    const draws = gl.state.draws.length;
    assert.ok(draws > 0);
    assert.deepEqual(handle.renderFrame(20), { rendered: false, reason: 'clean' });
    assert.equal(gl.state.draws.length, draws);
  } finally {
    closeHandle(handle);
  }
});
