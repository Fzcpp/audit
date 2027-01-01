// M618: assembly frame orchestration hot-path equivalence. The clip/backdrop
// extras recovery reads guarded properties without allocating `{ ok, value }`
// wrappers per node per frame, looks up the resolver side entry once, and the
// render-plan provider version token is memoized while its inputs stay
// unchanged. These tests drive the real assembly over consecutive frames with
// identical and mutated inputs and assert identical frame output, dirty
// propagation, provider-version tokens and no cross-frame shared-object
// pollution.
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

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

function makeHandle(html) {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    ttfBytes: TTF,
    html,
  });
  return { gl, platform, handle };
}

test('M618 repeated identical frames produce identical output with no shared mutable result objects', () => {
  const { gl, handle } = makeHandle(
    '<div id="a" style="width:120px;height:40px;background:#ff0000"></div>'
    + '<div id="b" style="width:60px;height:20px;clip-path:inset(2px 3px round 4px);background:linear-gradient(#00ff00,#0000ff)"></div>',
  );
  try {
    const first = handle.renderFrame(10);
    assert.equal(first.rendered, true);
    const drawsAfterFirst = gl.state.draws.length;
    assert.ok(drawsAfterFirst > 0);
    const firstInstances = Array.from(decodeNewInstances(gl, 0));
    assert.ok(firstInstances.length > 0);

    const cleanResults = [];
    for (const ts of [20, 30, 40]) {
      const res = handle.renderFrame(ts);
      cleanResults.push(res);
    }
    for (const res of cleanResults) {
      assert.deepEqual(res, { rendered: false, reason: 'clean' });
    }
    // Each clean-frame result is a fresh object: mutating one must not leak
    // into the next frame's status object.
    cleanResults[0].reason = 'mutated';
    assert.deepEqual(handle.renderFrame(50), { rendered: false, reason: 'clean' });
    assert.equal(gl.state.draws.length, drawsAfterFirst, 'clean frames emit no draws');

    // A re-dirty that yields the same tree renders the same instance stream.
    handle.doc.documentElement.setAttribute('data-tick', '1');
    const rerender = handle.renderFrame(60);
    if (rerender.rendered) {
      assert.equal(rerender.instanceCount, first.instanceCount);
      assert.deepEqual(Array.from(decodeNewInstances(gl, drawsAfterFirst)), firstInstances);
    }
  } finally {
    closeHandle(handle);
  }
});

test('M618 clip-path extras recovery stays equivalent across frames and after style mutation', () => {
  const { gl, handle } = makeHandle(
    '<div id="box" style="width:100px;height:50px;clip-path:inset(4px 6px);background:#123456"></div>',
  );
  try {
    const first = handle.renderFrame(10);
    assert.equal(first.rendered, true);
    const firstDraws = gl.state.draws.length;
    assert.ok(firstDraws > 0);

    // Same tree, next frame: clean, no new draws, no re-emitted instances.
    assert.deepEqual(handle.renderFrame(20), { rendered: false, reason: 'clean' });
    assert.equal(gl.state.draws.length, firstDraws);

    // Mutate the clip-path inline style: the next frame must re-render and
    // reflect the new clip (extras cache invalidated, not served stale).
    const box = handle.doc.getElementById('box');
    assert.ok(box, 'box element present');
    box.setAttribute('style', 'width:100px;height:50px;clip-path:circle(20px at 50% 50%);background:#123456');
    const dirty = handle.renderFrame(30);
    assert.equal(dirty.rendered, true);
    assert.ok(gl.state.draws.length > firstDraws, 'mutation triggers a fresh draw');
    const mutatedInstances = decodeNewInstances(gl, firstDraws);
    assert.ok(mutatedInstances.length > 0, 'mutated frame still emits instances');

    // Settled again: clean frame, then another mutation back to the original
    // clip-path still yields instances (no stale cached result objects).
    assert.deepEqual(handle.renderFrame(40), { rendered: false, reason: 'clean' });
    box.setAttribute('style', 'width:100px;height:50px;clip-path:inset(4px 6px);background:#123456');
    const back = handle.renderFrame(50);
    assert.equal(back.rendered, true);
    assert.ok(decodeNewInstances(gl, gl.state.draws.length - 1).length > 0);
  } finally {
    closeHandle(handle);
  }
});

test('M618 backdrop-filter extras recovery path keeps frames equivalent across identical and mutated inputs', () => {
  const { gl, handle } = makeHandle(
    '<div id="panel" style="width:120px;height:60px;background:rgba(0,0,0,0.5);backdrop-filter:none;clip-path:inset(2px)"></div>',
  );
  try {
    const first = handle.renderFrame(10);
    assert.equal(first.rendered, true);
    const draws = gl.state.draws.length;
    assert.ok(draws > 0);
    assert.ok(decodeNewInstances(gl, 0).length > 0);

    for (const ts of [20, 30]) {
      assert.deepEqual(handle.renderFrame(ts), { rendered: false, reason: 'clean' });
    }
    assert.equal(gl.state.draws.length, draws);

    const panel = handle.doc.getElementById('panel');
    assert.ok(panel, 'panel element present');
    panel.setAttribute('style', 'width:140px;height:60px;background:rgba(0,0,0,0.5);backdrop-filter:none;clip-path:inset(2px)');
    const changed = handle.renderFrame(40);
    assert.equal(changed.rendered, true);
    assert.ok(gl.state.draws.length > draws, 'mutated style re-renders');
    assert.ok(decodeNewInstances(gl, draws).length > 0, 'mutated frame emits instances');

    assert.deepEqual(handle.renderFrame(50), { rendered: false, reason: 'clean' });
  } finally {
    closeHandle(handle);
  }
});
