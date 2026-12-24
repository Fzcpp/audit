import test from 'node:test';
import assert from 'node:assert/strict';
import { TransitionController, parseTransitionList } from '../../src/transition/timeline.mjs';
import { TransitionManager } from '../../src/transition/color-tween.mjs';

/**
 * Simulated GPU mirror: ONLY updates bytes inside the dirty ranges returned by step()/tick().
 * Never reads full CPU view directly — strict emulation of incremental `bufferSubData` upload.
 * For TransitionController: dirty = array of [start, end) tuples.
 * For TransitionManager: dirty = Int32Array [s0, e0, s1, e1, ...], count = mgr.dirtyCount.
 */
function makeMirrorControllerUpload(view, gpuMirror) {
  return function uploadFromController(dirty) {
    assert.ok(Array.isArray(dirty));
    for (let i = 0; i < dirty.length; i += 1) {
      const r = dirty[i];
      assert.ok(Array.isArray(r) && r.length === 2);
      const s = r[0];
      const e = r[1];
      assert.ok(s >= 0 && e >= s && e <= view.byteLength);
      for (let byte = s; byte < e; byte += 4) {
        gpuMirror[byte >>> 2] = view[byte >>> 2];
      }
    }
  };
}

function makeMirrorManagerUpload(view, gpuMirror) {
  return function uploadFromManager(buf, mgr) {
    assert.ok(buf instanceof Int32Array);
    assert.ok(mgr.dirtyCount >= 0);
    for (let i = 0; i < mgr.dirtyCount; i += 1) {
      const s = buf[i * 2];
      const e = buf[i * 2 + 1];
      assert.ok(s >= 0 && e >= s && e <= view.byteLength, `valid byte range [${s}, ${e}) within ${view.byteLength}`);
      for (let byte = s; byte < e; byte += 4) {
        gpuMirror[byte >>> 2] = view[byte >>> 2];
      }
    }
  };
}

function assertMirrorEqualCpu(view, mirror, msg) {
  const u32Cpu = new Uint32Array(view.buffer, view.byteOffset, view.length);
  const u32Gpu = new Uint32Array(mirror.buffer, mirror.byteOffset, mirror.length);
  assert.deepEqual(u32Gpu, u32Cpu, `GPU mirror bytes must match CPU view byte-for-byte (${msg || ''})`);
}

test('P1-1 GPU mirror: opacity 0->1 200ms linear interrupted at t=100 back to 0 (100ms) — immediate step(100) uploads 0.5 (both Controller and Manager)', () => {
  // 1) TransitionController path
  {
    const view = new Float32Array(4);
    const mirror = new Float32Array(4);
    const upload = makeMirrorControllerUpload(view, mirror);
    const ctrl = new TransitionController({ target: view });

    ctrl.start(0, 0, 1, { duration: 200, easing: 'linear' }, 0);
    upload(ctrl.step(0));
    assert.equal(mirror[0], 0, 't=0 mirror = 0');

    upload(ctrl.step(50));
    assert.equal(mirror[0], 0.25, 't=50 mirror = 0.25');
    assertMirrorEqualCpu(view, mirror, 't=50');

    // Interrupt at t=100 back to 0 over 100ms.
    ctrl.start(0, 0, { duration: 100, easing: 'linear' }, 100);
    upload(ctrl.step(100)); // SAME FRAME immediate step(100)!
    assert.ok(Math.abs(mirror[0] - 0.5) < 1e-6, `t=100 interruption frame mirror must be 0.5, got ${mirror[0]}`);
    assertMirrorEqualCpu(view, mirror, 't=100 interruption frame');

    // Next ticks must continue moving (mirror not stuck at 0.5 due to prev === view comparisons).
    upload(ctrl.step(150));
    assert.ok(Math.abs(mirror[0] - 0.25) < 1e-6, `t=150 mirror advances to 0.25, got ${mirror[0]}`);
    assertMirrorEqualCpu(view, mirror, 't=150');

    upload(ctrl.step(200));
    assert.equal(mirror[0], 0, 't=200 mirror lands on exact 0');
    assertMirrorEqualCpu(view, mirror, 't=200');
  }

  // 2) TransitionManager path
  {
    const view = new Float32Array(4);
    const mirror = new Float32Array(4);
    const upload = makeMirrorManagerUpload(view, mirror);
    const mgr = new TransitionManager();

    mgr.startProperty(view, 0, 0, 1, { duration: 200, easing: 'linear' }, 0);
    upload(mgr.tick(0), mgr);
    assert.equal(mirror[0], 0);

    upload(mgr.tick(50), mgr);
    assert.equal(mirror[0], 0.25, 't=50 mirror = 0.25');

    mgr.startProperty(view, 0, 0, 0, { duration: 100, easing: 'linear' }, 100);
    upload(mgr.tick(100), mgr);
    assert.ok(Math.abs(mirror[0] - 0.5) < 1e-6, `t=100 manager tick mirror must be 0.5, got ${mirror[0]}`);
    assertMirrorEqualCpu(view, mirror, 't=100 manager interruption');

    upload(mgr.tick(150), mgr);
    assert.ok(Math.abs(mirror[0] - 0.25) < 1e-6);
    assertMirrorEqualCpu(view, mirror, 't=150 manager');

    upload(mgr.tick(200), mgr);
    assert.equal(mirror[0], 0);
    assertMirrorEqualCpu(view, mirror, 't=200 manager');
  }
});

test('P1-1 GPU mirror: interrupting to current value (or tiny delta) never stalls mirror on later ticks; subsequent interruption mirrors every frame', () => {
  const view = new Float32Array(4);
  const mirror = new Float32Array(4);
  const upload = makeMirrorControllerUpload(view, mirror);
  const ctrl = new TransitionController({ target: view });

  ctrl.start(0, 0, 1, { duration: 200, easing: 'linear' }, 0);
  upload(ctrl.step(0));
  upload(ctrl.step(50));
  assert.equal(mirror[0], 0.25);

  // Interrupt at t=100 to a value equal (or ~equal) to current interpolated value (0.5).
  ctrl.start(0, 0.5, { duration: 100, easing: 'linear' }, 100);
  upload(ctrl.step(100));
  assertMirrorEqualCpu(view, mirror, 'interrupt to current value frame');

  // Retarget again at t=125 (from mid-flight ~0.5) to a different target 0.25 and ensure mirror follows continuously.
  ctrl.start(0, 0.25, { duration: 100, easing: 'ease-in-out' }, 125);
  for (const now of [125, 130, 140, 150, 175, 225, 300]) {
    upload(ctrl.step(now));
    assertMirrorEqualCpu(view, mirror, `step at t=${now} after mid-flight retarget`);
  }

  // Manager variant with 4-channel non-linear retargets across 200 frames.
  const mView = new Float32Array(16);
  const mMirror = new Float32Array(16);
  const mUpload = makeMirrorManagerUpload(mView, mMirror);
  const mgr = new TransitionManager();
  mgr.startProperty(mView, 0, [0, 0, 0, 1], [1, 1, 1, 1], { duration: 400, easing: 'ease-in-out', premul: true }, 0);
  mUpload(mgr.tick(0), mgr);
  mUpload(mgr.tick(100), mgr);
  assertMirrorEqualCpu(mView, mMirror, 'color tick 100');

  // Interrupt color at t=100 to target that starts from current interpolated color.
  mgr.startProperty(mView, 0, undefined, [0.2, 0.8, 0.4, 0.6], { duration: 150, easing: 'linear', premul: true }, 100);
  mUpload(mgr.tick(100), mgr);
  assertMirrorEqualCpu(mView, mMirror, 'color interruption frame t=100 (merged 16B span)');
  for (let now = 110; now <= 260; now += 7) {
    mUpload(mgr.tick(now), mgr);
    assertMirrorEqualCpu(mView, mMirror, `color mirror byte-equal at t=${now}`);
  }
  assert.deepEqual(Array.from(mMirror.slice(0, 4)), Array.from(mView.slice(0, 4)), 'lands on exact target color');
});

test('P1-1 GPU mirror: duration:0 immediate writes, immediate negative-delay completions, writeImmediate applyPatch and finishAll all reach GPU mirror', () => {
  // Controller: duration:0
  {
    const view = new Float32Array(16);
    const mirror = new Float32Array(16).fill(0);
    const upload = makeMirrorControllerUpload(view, mirror);
    const ctrl = new TransitionController({ target: view });

    ctrl.start(0, 0, 1, { duration: 0, easing: 'linear' }, 0);
    upload(ctrl.step(0));
    assert.equal(mirror[0], 1, 'duration:0 reaches mirror on immediate step');
    assertMirrorEqualCpu(view, mirror);

    // Multiple duration:0 writes on same field before one step -> merged, final value lands.
    ctrl.start(4, 0, 0.3, { duration: 0, easing: 'linear' }, 10);
    ctrl.start(4, 0, 0.7, { duration: 0, easing: 'linear' }, 10);
    ctrl.start(4, 0, 0.9, { duration: 0, easing: 'linear' }, 10);
    const r = ctrl.step(10);
    upload(r);
    assert.equal(mirror[1], Math.fround(0.9));
    assert.ok(r.length <= 2, 'overlapping duration:0 writes coalesce');
    assertMirrorEqualCpu(view, mirror);

    // Negative delay >= duration -> immediate completion must report dirty.
    ctrl.start(8, 5, 9, { duration: 200, delay: -250, easing: 'linear' }, 20);
    upload(ctrl.step(20));
    assert.equal(mirror[2], 9, 'immediate negative-delay completion reported dirty');
    assertMirrorEqualCpu(view, mirror);
  }

  // Controller: finishAll and applyPatch(writeImmediate=true)
  {
    const view = new Float32Array(16);
    const mirror = new Float32Array(16).fill(0);
    const upload = makeMirrorControllerUpload(view, mirror);
    const ctrl = new TransitionController({ target: view, fieldMap: { opacity: 0, width: 4 } });

    ctrl.start(0, 0, 1, { duration: 1000, easing: 'linear' }, 0);
    ctrl.start(4, 0, 100, { duration: 1000, easing: 'linear' }, 0);
    upload(ctrl.step(250));
    assertMirrorEqualCpu(view, mirror);
    assert.ok(mirror[0] < 1);

    ctrl.finishAll();
    upload(ctrl.step(250)); // step at SAME timestamp right after finishAll
    assert.equal(mirror[0], 1, 'finishAll opacity lands on mirror immediately');
    assert.equal(mirror[1], 100, 'finishAll width lands on mirror immediately');
    assertMirrorEqualCpu(view, mirror, 'after finishAll + step(same time)');

    // applyPatch writeImmediate for unmatched properties / none / 0s properties.
    ctrl.applyPatch([[8, 42]], parseTransitionList('none'), 500, true);
    upload(ctrl.step(500));
    assert.equal(mirror[2], 42, 'applyPatch immediate write with transition:none reaches mirror');
    assertMirrorEqualCpu(view, mirror);

    ctrl.applyPatch([{ byteOffset: 12, value: 77 }], parseTransitionList('all 0s linear'), 500, true);
    upload(ctrl.step(500));
    assert.equal(mirror[3], 77, 'applyPatch 0s duration immediate write reaches mirror');
    assertMirrorEqualCpu(view, mirror);

    // Manager finishAll
    const mView = new Float32Array(32);
    const mMirror = new Float32Array(32);
    const mUpload = makeMirrorManagerUpload(mView, mMirror);
    const mgr = new TransitionManager();
    mgr.startProperty(mView, 0, 0, 1, { duration: 1000, easing: 'linear' }, 0);
    mgr.startProperty(mView, 16, [1, 0, 0, 1], [0, 0, 1, 1], { duration: 1000, easing: 'linear' }, 0);
    mUpload(mgr.tick(200), mgr);
    assertMirrorEqualCpu(mView, mMirror);

    mgr.finishAll();
    mUpload(mgr.tick(200), mgr);
    assert.equal(mMirror[0], 1, 'manager finishAll scalar reaches mirror');
    assert.deepEqual(Array.from(mMirror.slice(4, 8)), [0, 0, 1, 1], 'manager finishAll color reaches mirror (16B span)');
    assertMirrorEqualCpu(mView, mMirror, 'manager after finishAll');
  }
});

test('P1-2 capacity: default TransitionManager handles 65 non-adjacent duration:0 writes (>64 slots), same-field 100 writes coalesce, and stays healthy across subsequent ticks', () => {
  // 1) 65 DIFFERENT non-adjacent offsets (spacing 8 bytes -> 65 separate [s, s+4) spans after merging adjacent gaps? no, gap of 4 bytes separates them)
  {
    const view = new Float32Array(512);
    const mirror = new Float32Array(512).fill(0);
    const upload = makeMirrorManagerUpload(view, mirror);
    const mgr = new TransitionManager(); // default capacity = 64

    for (let i = 0; i < 65; i += 1) {
      mgr.startProperty(view, i * 8, 0, 1, { duration: 0, easing: 'linear' }, 0);
    }
    // Must NOT throw on tick(0), tick(16), tick(32)...
    const buf0 = mgr.tick(0);
    assert.ok(buf0 instanceof Int32Array);
    assert.equal(mgr.dirtyCount, 65, '65 non-adjacent fields produce 65 dirty ranges (> default capacity 64, must grow cleanly)');
    assert.ok(buf0.length >= 65 * 2);
    upload(buf0, mgr);
    assertMirrorEqualCpu(view, mirror, 'all 65 fields uploaded to GPU mirror via dirty spans');
    for (let i = 0; i < 65; i += 1) assert.equal(mirror[i * 2], 1);

    // Subsequent ticks stay healthy (no TypeError, no stale dirty re-emission).
    for (let k = 0; k < 100; k += 1) {
      const b = mgr.tick(16 + k);
      assert.ok(b instanceof Int32Array);
      assert.equal(mgr.dirtyCount, 0, 'idle tick emits nothing (pending spans fully drained)');
      assertMirrorEqualCpu(view, mirror, `post-overflow healthy tick #${k}`);
    }

    // Continue running a normal transition after the burst.
    mgr.startProperty(view, 0, 1, 0, { duration: 100, easing: 'linear' }, 500);
    upload(mgr.tick(550), mgr);
    assert.ok(Math.abs(mirror[0] - 0.5) < 1e-6);
    assertMirrorEqualCpu(view, mirror, 'normal transition still works after burst');
  }

  // 2) 65 ADJACENT duration:0 offsets (i*4) merge into a single continuous span [0, 260)
  {
    const view = new Float32Array(128);
    const mirror = new Float32Array(128).fill(0);
    const upload = makeMirrorManagerUpload(view, mirror);
    const mgr = new TransitionManager();
    for (let i = 0; i < 65; i += 1) {
      mgr.startProperty(view, i * 4, 0, 1, { duration: 0 }, 0);
    }
    const buf = mgr.tick(0);
    upload(buf, mgr);
    assertMirrorEqualCpu(view, mirror, 'all 65 adjacent fields updated on GPU mirror');
    for (let i = 0; i < 65; i += 1) assert.equal(mirror[i], 1);
    for (let i = 65; i < 128; i += 1) assert.equal(mirror[i], 0, 'untouched fields outside dirty spans stay 0 in mirror');
    assert.ok(mgr.dirtyCount <= 65);
    // Extra ticks after burst never throw.
    for (let i = 0; i < 10; i += 1) mgr.tick(1 + i);
  }

  // 3) SAME field 100 duration:0 writes -> 1 dirty span, mirror equals LAST target value.
  {
    const view = new Float32Array(8);
    const mirror = new Float32Array(8);
    const upload = makeMirrorManagerUpload(view, mirror);
    const mgr = new TransitionManager();

    for (let i = 1; i <= 100; i += 1) {
      mgr.startProperty(view, 0, i - 1, i, { duration: 0, easing: 'linear' }, 0);
    }
    const buf = mgr.tick(0);
    upload(buf, mgr);
    assert.equal(mgr.dirtyCount, 1, `same-field 100 duration:0 writes merge into 1 dirty range, got ${mgr.dirtyCount}`);
    assert.equal(mirror[0], 100, 'mirror value equals last target value (100)');
    assertMirrorEqualCpu(view, mirror);

    // Subsequent ticks remain clean and functional.
    for (let i = 0; i < 20; i += 1) {
      const b = mgr.tick(10 + i);
      assert.equal(mgr.dirtyCount, 0);
      assert.equal(buf, b, 'dirtyBuffer reference remains constant once sized');
    }
  }
});

test('P2 regressions: TransitionManager.clear() recycles pending tracks to pool; applyPatch tuple matches "all" and 0s does not report started transition', () => {
  // P2-1: clear() with pending immediate-write tracks recycles them instead of leaking new instances.
  {
    const view = new Float32Array(16);
    const mgr = new TransitionManager();
    const allTracks = new Set();

    // Warm up pool with one duration:0 cycle then clear, track total distinct instances ever seen via pool arrays.
    for (let cycle = 0; cycle < 1000; cycle += 1) {
      mgr.startProperty(view, 0, 0, cycle + 1, { duration: 0, easing: 'linear' }, 0);
      mgr.clear();
      for (const t of mgr._freeScalar) allTracks.add(t);
      for (const t of mgr._freeColor) allTracks.add(t);
    }
    assert.ok(allTracks.size <= 4, `1000 duration:0 + clear() cycles must recycle pool tracks (distinct instances = ${allTracks.size})`);
    // And normal transitions still work after mass clear cycles.
    mgr.startProperty(view, 0, 0, 2, { duration: 100, easing: 'linear' }, 0);
    mgr.tick(50);
    assert.ok(Math.abs(view[0] - 1) < 1e-6);
    mgr.clear();
  }

  // P2-2a: tuple entries [byteOffset, value] match 'all' transition entries in applyPatch.
  {
    const view = new Float32Array(8);
    const mirror = new Float32Array(8).fill(0);
    const upload = makeMirrorControllerUpload(view, mirror);
    const ctrl = new TransitionController({ target: view });

    const started = ctrl.applyPatch([[0, 1]], parseTransitionList('all 200ms linear'), 0, true);
    assert.equal(started, 1, 'tuple [byteOffset, value] matches "all" transition in applyPatch');
    assert.equal(ctrl.activeCount, 1, 'tuple applyPatch starts an active transition instead of writing immediately');
    assert.equal(view[0], 0, 'value is not jumped to end when transition starts');
    upload(ctrl.step(100));
    assert.ok(Math.abs(mirror[0] - 0.5) < 1e-6, 'tuple-applied transition progresses at t=100ms');
    assertMirrorEqualCpu(view, mirror);

    // Tuple does NOT match a specific non-all property list (only 'all').
    const specific = ctrl.applyPatch([[4, 50]], parseTransitionList('opacity 200ms linear'), 0, true);
    assert.equal(specific, 0);
    assert.equal(view[1], 50, 'unmatched tuple falls back to writeImmediate and is marked dirty');
    upload(ctrl.step(0));
    assert.equal(mirror[1], 50, 'unmatched tuple immediate write reaches mirror on next step');
    assertMirrorEqualCpu(view, mirror);

    // P2-2b: 0s duration item reports 0 transitions started (not 1).
    const zeroCount = ctrl.applyPatch([[0, 2]], parseTransitionList('all 0s linear'), 500, true);
    assert.equal(zeroCount, 0, '0s transition must not be reported as a started transition');
    assert.equal(ctrl.getTrack(0), null, 'no active track for 0s transition');
    upload(ctrl.step(500));
    assert.equal(mirror[0], 2);
    assertMirrorEqualCpu(view, mirror);
  }
});

test('GPU mirror end-to-end random stress: 2000 mixed start/interrupt/duration0/finishAll/applyPatch steps — mirror always byte-equal to view', () => {
  const view = new Float32Array(64);
  const mirror = new Float32Array(64);
  const ctrl = new TransitionController({ target: view });
  const uploadCtrl = makeMirrorControllerUpload(view, mirror);

  let seed = 123456789;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  // Deterministic PRNG-driven mixed workload.
  let now = 0;
  for (let step = 0; step < 2000; step += 1) {
    now += Math.floor(rand() * 20);
    const op = rand();
    if (op < 0.55) {
      const byteOffset = Math.floor(rand() * 16) * 4;
      const toVal = Math.round(rand() * 100) / 10;
      const dur = rand() < 0.2 ? 0 : Math.floor(rand() * 150);
      const delay = rand() < 0.2 ? -Math.floor(rand() * 80) : Math.floor(rand() * 30);
      const easing = rand() < 0.5 ? 'linear' : 'ease-in-out';
      // Mix 4-arg and 5-arg forms.
      if (rand() < 0.5) ctrl.start(byteOffset, toVal, { duration: dur, delay, easing }, now);
      else ctrl.start(byteOffset, view[byteOffset >>> 2], toVal, { duration: dur, delay, easing }, now);
    } else if (op < 0.7) {
      ctrl.finishAll();
    } else if (op < 0.85) {
      ctrl.applyPatch([[Math.floor(rand() * 16) * 4, Math.round(rand() * 10)]], parseTransitionList(rand() < 0.5 ? 'none' : 'all 50ms linear'), now, true);
    }
    uploadCtrl(ctrl.step(now));
    assertMirrorEqualCpu(view, mirror, `Controller random stress step ${step} at now=${now}`);
  }

  // Same random stress on TransitionManager (both scalar and color tracks, shared views, multi-view).
  const mView = new Float32Array(64);
  const mMirror = new Float32Array(64);
  const mUpload = makeMirrorManagerUpload(mView, mMirror);
  const mgr = new TransitionManager({ capacity: 8 });
  now = 0;
  for (let step = 0; step < 2000; step += 1) {
    now += Math.floor(rand() * 15);
    const r = rand();
    if (r < 0.5) {
      const off = Math.floor(rand() * 16) * 4;
      const dur = rand() < 0.3 ? 0 : Math.floor(rand() * 120);
      mgr.startProperty(mView, off, undefined, Math.round(rand() * 100) / 10, { duration: dur, easing: 'ease-in', premul: true }, now);
    } else if (r < 0.7) {
      const off = Math.floor(rand() * 12) * 4;
      const dur = rand() < 0.25 ? 0 : Math.floor(rand() * 120);
      mgr.startProperty(mView, off, undefined, [rand(), rand(), rand(), rand()], { duration: dur, easing: 'linear', premul: true }, now);
    } else if (r < 0.82) {
      mgr.finishAll();
    }
    const b = mgr.tick(now);
    mUpload(b, mgr);
    assertMirrorEqualCpu(mView, mMirror, `Manager random stress step ${step} at now=${now}`);
  }
});

test('Hot-path zero-allocation buffer & tuple references remain constant after warmup even with interruptions and duration:0 writes', () => {
  const view = new Float32Array(1024);
  const mgr = new TransitionManager({ capacity: 64 });
  // Pre-warm with 80 distinct non-adjacent duration:0 fields so dirty buffers grow once on the cold path.
  for (let i = 0; i < 80; i += 1) {
    mgr.startProperty(view, i * 8, 0, 1, { duration: 0 }, 0);
  }
  mgr.tick(0); // flush and grow dirty buffers outside steady loop

  // Start long-lived transitions on non-adjacent offsets so dirtyCount is stable and non-zero.
  for (let i = 0; i < 32; i += 1) {
    mgr.startProperty(view, i * 16, 0, 1, { duration: 10000000, easing: 'linear' }, 0);
  }
  const firstBuf = mgr.tick(1);
  const firstList = mgr.dirtyList;
  const tupleRefs = firstList.slice();

  for (let i = 0; i < 10000; i += 1) {
    if (i % 500 === 0) {
      // Occasional duration:0 write (coalesced into existing dirty spans, no buffer growth).
      mgr.startProperty(view, 4, 0, 0.5, { duration: 0 }, 2 + i);
    }
    const b = mgr.tick(2 + i);
    assert.equal(b, firstBuf, `tick #${i} returns the exact same Int32Array reference`);
    assert.equal(mgr.dirtyList, firstList, 'dirtyList reference constant');
    for (let k = 0; k < mgr.dirtyCount; k += 1) {
      assert.equal(firstList[k], tupleRefs[k], `tuple #${k} reference constant at tick ${i}`);
    }
  }
});

test('Multi-view dirty uploads via dirtyViews[k] route each byte range to its exact target view mirror (no cross-view leak)', () => {
  const views = [new Float32Array(128), new Float32Array(128), new Float32Array(128)];
  const mirrors = views.map(() => new Float32Array(128));
  const mgr = new TransitionManager({ capacity: 8 });

  let seed = 42424242;
  const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  let now = 0;
  for (let step = 0; step < 1500; step += 1) {
    now += Math.floor(rand() * 20);
    const ops = 1 + Math.floor(rand() * 5);
    for (let k = 0; k < ops; k += 1) {
      const vi = Math.floor(rand() * 3);
      const v = views[vi];
      const off = Math.floor(rand() * 28) * 4;
      const dur = rand() < 0.35 ? 0 : Math.floor(rand() * 120);
      if (rand() < 0.7) {
        mgr.startProperty(v, off, undefined, rand(), { duration: dur, easing: 'linear' }, now);
      } else {
        mgr.startProperty(v, off, undefined, [rand(), rand(), rand(), 1], { duration: dur, premul: true }, now);
      }
    }
    if (rand() < 0.05) mgr.finishAll();
    const buf = mgr.tick(now);
    assert.equal(mgr.dirtyList.length, mgr.dirtyCount);
    for (let k = 0; k < mgr.dirtyCount; k += 1) {
      const targetView = mgr.dirtyViews[k];
      const mirror = mirrors[views.indexOf(targetView)];
      const s = buf[k * 2];
      const e = buf[k * 2 + 1];
      for (let byte = s; byte < e; byte += 4) mirror[byte >>> 2] = targetView[byte >>> 2];
      // dirtyList tuple matches dirtyBuffer pairs.
      assert.equal(mgr.dirtyList[k][0], s);
      assert.equal(mgr.dirtyList[k][1], e);
    }
    for (let vi = 0; vi < 3; vi += 1) assertMirrorEqualCpu(views[vi], mirrors[vi], `multi-view tick ${step} view ${vi}`);
  }

  // Multi-view TransitionController with dirtyViews routing + clear() pool integrity.
  const cViews = [new Float32Array(64), new Float32Array(64)];
  const cMirrors = [new Float32Array(64), new Float32Array(64)];
  const ctrl = new TransitionController({ target: cViews[0] });
  for (let step = 0; step < 200; step += 1) {
    now += 10;
    if (step % 7 === 0) ctrl.clear();
    for (let k = 0; k < 12; k += 1) {
      const vi = k % 2;
      ctrl.start(cViews[vi], (k % 6) * 8, undefined, k + step, { duration: k % 3 === 0 ? 0 : 50, easing: 'linear' }, now);
    }
    const ranges = ctrl.step(now);
    for (let k = 0; k < ranges.length; k += 1) {
      const v = ctrl.dirtyViews[k];
      const m = cMirrors[cViews.indexOf(v)];
      for (let byte = ranges[k][0]; byte < ranges[k][1]; byte += 4) m[byte >>> 2] = v[byte >>> 2];
    }
    assertMirrorEqualCpu(cViews[0], cMirrors[0], `ctrl multi-view step ${step} view0`);
    assertMirrorEqualCpu(cViews[1], cMirrors[1], `ctrl multi-view step ${step} view1`);
    assert.equal(new Set(ctrl._free).size, ctrl._free.length, 'no duplicate tracks in Controller _free');
    assert.equal(ctrl.activeCount + ctrl._free.length, ctrl._pool.length, 'Controller pool conservation holds');
  }
});
