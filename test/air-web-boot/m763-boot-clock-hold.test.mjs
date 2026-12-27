// M763 boot clock hold option while media gated (pure Node, stub assembly):
// - Default-off: `options.holdClockWhileMediaGated` unset/false leaves the
//   M701/M737 semantics verbatim — gated ticks advance the boot clock, held
//   callbacks drain at the presenting instant, and gate diagnostics gain
//   only the zero-valued M763 fields (`holdClock:false`, heldElapsedMs:0,
//   heldMs:0). No boxhead/game special-casing anywhere.
// - Hold on: the game-visible tick/now instants freeze at the episode's
//   first gated instant while the gate holds (rAF args, boot.now(),
//   assembly stamps, webhost performance.now all stay frozen); the gate
//   budget still runs on the raw wall source, so the 5000ms fail-open
//   fires at exactly the same wall instant as without the hold. The first
//   presented frame reports heldElapsedMs/heldMs and drains held callbacks
//   at the frozen instant (zero hold delta); steady frames carry neither.
// - createBootClock unit contract (hold:true): holdAt/releaseHold freeze
//   and resume-from-frozen semantics, holdOffsetMs folding, double-hold /
//   release-when-not-held no-ops, virtual setTime clearing the offset.
// - M763 r2 (P2-1): after a release, live source readings and explicit
//   raw-axis stamps rebase by holdOffsetMs in tick()/now() — the first
//   post-release tick reports the normal frame interval (delta 16), not
//   the whole hold gap; repeat episodes keep folding on the raw scale.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { createBootClock } from '../../src/air-web-boot/platform.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  createStubAssemblyFactory,
} from './helpers.mjs';

const BASE = 'https://games.test/game/index.html';
const GATED_HTML = '<html><body><canvas id="gl" width="300" height="150"></canvas><img id="pic" src="hero.png"><div id="menu">MENU</div><script>setup</script></body></html>';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushAsync(turns = 10) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function gatedBoot({ fetch, bootOptions = {}, game } = {}) {
  const envBundle = createFakeEnv();
  const env = envBundle.env;
  env.fetch = fetch;
  env.decodeImage = () => Promise.resolve({ image: { id: 'img' }, width: 4, height: 4 });
  const stub = createStubAssemblyFactory({});
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html: GATED_HTML,
      virtualTime: 0,
      evaluator: createRecordingEvaluator({
        run(record) { if (typeof game === 'function') game(record.win); },
      }).evaluate,
      ...bootOptions,
      deps: { createAssembly: stub },
    },
  });
  return { boot, stub, envBundle };
}

function okFetch(gate) {
  return () => gate.promise;
}

// ---------------------------------------------------------------------------
// createBootClock hold unit contract
// ---------------------------------------------------------------------------

test('m763 clock: holdAt freezes tick/now, releaseHold resumes from frozen and folds holdOffsetMs (live)', () => {
  let source = 1000;
  const clock = createBootClock({ now: () => source, hold: true });
  assert.equal(clock.holdStats().holdEnabled, true);
  assert.equal(clock.isHeld(), false);
  assert.deepEqual(clock.tick(1000), { timestamp: 1000, advanced: true, deltaMs: 0 });
  clock.holdAt(1000);
  assert.equal(clock.isHeld(), true);
  assert.equal(clock.now(), 1000, 'held now() is frozen even though the source moves');
  source = 1048;
  assert.equal(clock.rawNow(), 1048, 'raw wall source keeps advancing while held');
  const heldTick = clock.tick(1048);
  assert.equal(heldTick.timestamp, 1000, 'held tick returns the frozen instant');
  assert.equal(heldTick.held, true);
  assert.equal(clock.getStats().clampedTicks, 0, 'a held tick is absorbed, not a rewind clamp');
  const rel = clock.releaseHold(1048);
  assert.equal(rel.held, false);
  assert.equal(rel.heldGapMs, 48);
  assert.equal(clock.now(), 1000, 'game-visible time resumes from the frozen point');
  assert.equal(clock.getStats().holdOffsetMs, 48);
  source = 1064;
  // M763 r2: the explicit raw stamp rebases by holdOffsetMs (1064-48=1016,
  // delta 16) — the 48ms hold gap never reaches game callbacks.
  assert.deepEqual(clock.tick(1064), { timestamp: 1016, advanced: true, deltaMs: 16 });
});

test('m763 clock: hold is a no-op without hold:true; double-hold keeps first freeze; release-when-not-held is a no-op', () => {
  let source = 10;
  const plain = createBootClock({ now: () => source });
  assert.equal(plain.holdStats().holdEnabled, false);
  plain.holdAt(10);
  assert.equal(plain.isHeld(), false, 'holdAt without hold:true never freezes');
  assert.equal(plain.tick(20).timestamp, 20);

  const clock = createBootClock({ now: () => source, hold: true });
  clock.tick(10);
  clock.holdAt(10);
  clock.holdAt(50);
  assert.equal(clock.holdStats().heldAt, 10, 'second holdAt keeps the first freeze');
  assert.equal(clock.tick(50).timestamp, 10);
  const first = clock.releaseHold(50);
  assert.equal(first.heldGapMs, 40);
  const second = clock.releaseHold(60);
  assert.equal(second.held, false);
  assert.equal(clock.getStats().holdOffsetMs, 40, 'release when not held does not double-count');
});

test('m763 clock: virtual setTime scrub clears the hold offset (M763)', () => {
  const clock = createBootClock({ virtual: true, startTime: 100, hold: true });
  clock.tick(100);
  clock.holdAt(100);
  assert.equal(clock.tick(300).timestamp, 100, 'virtual held tick stays frozen at the anchor');
  clock.setTime(500);
  assert.equal(clock.isHeld(), true);
  assert.equal(clock.now(), 500, 'scrub rewinds the frozen instant with the clock');
  assert.equal(clock.getStats().holdOffsetMs, 0, 'scrub cancels the accumulated offset');
  assert.equal(clock.tick(600).timestamp, 500, 'still held after scrub until release');
  const rel = clock.releaseHold(600);
  assert.equal(rel.heldGapMs, 100);
  sourceUnusedGuard(clock);
  // M763 r2: the scrub cleared the pre-hold offset; the held release at 600
  // folds a fresh 100ms (600-500), so the next raw stamp rebases to 532.
  assert.equal(clock.getStats().holdOffsetMs, 100);
  assert.deepEqual(clock.tick(632), { timestamp: 532, advanced: true, deltaMs: 32 });
});

// M763 r2 (reviewer P2-1): live no-stamp resume must not leak the hold gap
// into the next tick delta. hold 1000->1064 folds offset 64; the tick at
// source 1080 must report delta 16 (timestamp 1016), not 80.
test('m763 clock: live no-stamp tick after release rebases by holdOffsetMs (delta 16, not the hold gap)', () => {
  let source = 1000;
  const clock = createBootClock({ now: () => source, hold: true });
  clock.tick(1000);
  clock.holdAt(1000);
  source = 1016;
  assert.equal(clock.tick(1016).timestamp, 1000);
  source = 1048;
  assert.equal(clock.tick(1048).timestamp, 1000);
  source = 1064;
  const rel = clock.releaseHold(1064);
  assert.equal(rel.heldGapMs, 64);
  assert.equal(clock.now(), 1000, 'now() resumes from the frozen point');
  source = 1080;
  assert.equal(clock.now(), 1016, 'live now() rebases the raw source by holdOffsetMs');
  assert.equal(clock.rawNow(), 1080, 'raw wall standpoint stays unrebased');
  const resumed = clock.tick();
  assert.equal(resumed.timestamp, 1016, 'no-stamp resume lands one frame past the freeze');
  assert.equal(resumed.deltaMs, 16, 'delta is the normal frame interval, not the 80ms hold gap');
  source = 1096;
  assert.deepEqual(clock.tick(1096), { timestamp: 1032, advanced: true, deltaMs: 16 }, 'explicit stamps rebase the same way');
  assert.equal(clock.now(), 1032);
});

test('m763 clock: repeat hold episodes fold on the raw scale without double-counting the offset', () => {
  let source = 1000;
  const clock = createBootClock({ now: () => source, hold: true });
  clock.tick(1000);
  clock.holdAt(1000);
  source = 1048;
  clock.tick(1048);
  source = 1064;
  clock.releaseHold(1064);
  assert.equal(clock.getStats().holdOffsetMs, 64);
  source = 1080;
  assert.deepEqual(clock.tick(1080), { timestamp: 1016, advanced: true, deltaMs: 16 });
  source = 1112;
  assert.deepEqual(clock.tick(1112), { timestamp: 1048, advanced: true, deltaMs: 32 });
  // Second freeze arrives on the raw axis (1112); game-visible freeze is 1048.
  clock.holdAt(1112);
  assert.equal(clock.holdStats().heldAt, 1048, 'repeat freeze is the rebased game instant');
  source = 1128;
  assert.equal(clock.tick(1128).timestamp, 1048);
  source = 1144;
  const rel2 = clock.releaseHold(1144);
  assert.equal(rel2.heldGapMs, 32, 'second gap measures raw-vs-raw (1144-1112), offset not double-counted');
  assert.equal(clock.getStats().holdOffsetMs, 96);
  source = 1160;
  assert.deepEqual(clock.tick(1160), { timestamp: 1064, advanced: true, deltaMs: 16 });
});

function sourceUnusedGuard(clock) {
  assert.equal(typeof clock.now(), 'number');
}

// ---------------------------------------------------------------------------
// Boot integration
// ---------------------------------------------------------------------------

test('m763 boot: default-off holdClockWhileMediaGated leaves gated clock advance and zeroed diagnostics untouched', async () => {
  const gate = deferred();
  const seen = [];
  const { boot } = gatedBoot({
    fetch: okFetch(gate),
    game(win) {
      win.__gl = win.document.getElementById('gl').getContext('webgl2');
      const loop = (ts) => { seen.push(ts); win.requestAnimationFrame(loop); };
      win.requestAnimationFrame(loop);
    },
  });
  try {
    await boot.init();
    const g1 = boot.render(1000);
    assert.equal(g1.reason, 'images-pending');
    assert.equal('clockHeld' in g1, false, 'default-off gated results carry no held-clock fields');
    assert.equal('heldElapsedMs' in g1, false);
    const g2 = boot.render(1016);
    assert.equal(g2.mediaGateHeldMs, 16, 'M737 held bookkeeping unchanged when the option is off');
    let gateDiag = boot.getDiagnostics().imageResources.gate;
    assert.equal(gateDiag.holdClock, false);
    assert.equal(gateDiag.clockHeld, false);
    assert.equal(gateDiag.heldElapsedMs, 0);
    assert.equal(gateDiag.heldMs, 0);
    assert.equal(boot.now(), 1016, 'default mode: boot clock advances through gated ticks');

    gate.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(new Uint8Array([1]).buffer) });
    await flushAsync();
    const presented = boot.render(1048);
    assert.equal(presented.rendered, true);
    assert.deepEqual(seen, [1048], 'default mode: held callbacks drain at the presenting instant (giant delta)');
    assert.equal('heldElapsedMs' in presented, false);
    assert.equal('heldMs' in presented, false);
    gateDiag = boot.getDiagnostics().imageResources.gate;
    assert.equal(gateDiag.heldTicks, 2);
  } finally {
    boot.dispose();
  }
});

test('m763 boot: holdClockWhileMediaGated freezes tick/now during gated ticks; first presented frame drains at the frozen instant', async () => {
  const gate = deferred();
  const seen = [];
  const perfSeen = [];
  const { boot, stub } = gatedBoot({
    bootOptions: { holdClockWhileMediaGated: true, mediaGateTimeoutMs: 5000 },
    fetch: okFetch(gate),
    game(win) {
      win.__gl = win.document.getElementById('gl').getContext('webgl2');
      const loop = (ts) => { seen.push(ts); perfSeen.push(win.performance.now()); win.requestAnimationFrame(loop); };
      win.requestAnimationFrame(loop);
    },
  });
  try {
    await boot.init();
    const g1 = boot.render(1000);
    assert.equal(g1.reason, 'images-pending');
    assert.equal(g1.timestamp, 1000);
    assert.equal(g1.clockHeld, true);
    assert.equal(g1.heldElapsedMs, 0, 'first gated tick anchors the freeze (span 0)');
    assert.equal(boot.now(), 1000);

    const g2 = boot.render(1016);
    assert.equal(g2.timestamp, 1000, 'held ticks report the frozen instant, not the host stamp');
    assert.equal(g2.heldElapsedMs, 16, 'held span tracks raw wall elapsed');
    assert.equal(g2.mediaGateHeldMs, 16);
    const g3 = boot.render(1048);
    assert.equal(g3.timestamp, 1000);
    assert.equal(g3.heldElapsedMs, 48);
    assert.deepEqual(seen, [], 'held game callbacks never drain on gated ticks');
    assert.equal(boot.now(), 1000, 'boot.now() stays frozen while held');

    const gateDiag = boot.getDiagnostics().imageResources.gate;
    assert.equal(gateDiag.holdClock, true);
    assert.equal(gateDiag.clockHeld, true);
    assert.equal(gateDiag.heldElapsedMs, 48);
    assert.equal(boot.getDiagnostics().clock.held, true);
    assert.equal(boot.getDiagnostics().clock.timestamp, 1000);

    gate.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(new Uint8Array([1]).buffer) });
    await flushAsync();
    const presented = boot.render(1064);
    assert.equal(presented.rendered, true);
    assert.equal(presented.timestamp, 1000, 'first presented frame presents at the frozen instant');
    assert.equal(presented.mediaGateHeldTicks, 3);
    assert.equal(presented.mediaGateHeldMs, 48);
    assert.equal(presented.heldElapsedMs, 64, 'first presented frame surfaces the released wall gap (presenting stamp included)');
    assert.equal(presented.heldMs, 64);
    assert.deepEqual(seen, [1000], 'held callback drains at the frozen instant (zero hold delta)');
    assert.deepEqual(perfSeen, [1000], 'webhost performance.now() is frozen with the boot clock');
    assert.equal(stub.instances[0].record.renderFrameCalls.at(-1), 1000, 'assembly frame stamp is the frozen instant');

    const steady = boot.render(1080);
    assert.equal(steady.rendered, true);
    // M763 r2 (P2-1): the presenting stamp (1064) folded into holdOffsetMs
    // at release, so the next raw stamp (1080) rebases to 1016 — one normal
    // frame past the frozen instant, not an 80ms giant delta.
    assert.equal(steady.timestamp, 1016, 'clock resumes from the frozen point with a normal frame step');
    assert.deepEqual(seen, [1000, 1016], 'post-release callback delta is 16, not the hold gap');
    assert.equal('heldElapsedMs' in steady, false, 'steady presented frames carry no held fields');
    assert.equal('heldMs' in steady, false);
    const after = boot.getDiagnostics().imageResources.gate;
    assert.equal(after.clockHeld, false);
    assert.equal(after.heldElapsedMs, 64, 'last released gap stays readable after the hold closes');
    assert.equal(after.heldMs, 64);
    assert.equal(boot.getDiagnostics().clock.holdOffsetMs, 64);
  } finally {
    boot.dispose();
  }
});

test('m763 boot: gate fail-open budget still fires at exactly 5000ms wall under the held clock (split clocks)', async () => {
  const gate = deferred();
  const seen = [];
  const { boot } = gatedBoot({
    bootOptions: { holdClockWhileMediaGated: true, mediaGateTimeoutMs: 5000 },
    fetch: okFetch(gate),
    game(win) {
      win.__gl = win.document.getElementById('gl').getContext('webgl2');
      const loop = (ts) => { seen.push(ts); win.requestAnimationFrame(loop); };
      win.requestAnimationFrame(loop);
    },
  });
  try {
    await boot.init();
    assert.equal(boot.render(0).reason, 'images-pending');
    assert.equal(boot.render(4999).reason, 'images-pending', 'one ms short of the wall budget: still gated');
    assert.equal(boot.render(4999).heldElapsedMs, 4999, 'raw hold span tracks wall time while frozen');
    const failOpen = boot.render(5000);
    assert.equal(failOpen.rendered, true, 'wall budget reached -> fail open at exactly 5000ms');
    assert.equal(failOpen.mediaGateTimedOut, true);
    assert.equal(failOpen.timestamp, 0, 'fail-open frame presents at the frozen instant');
    assert.deepEqual(seen, [0], 'held callbacks drain at the frozen instant on the fail-open frame');
    assert.equal(failOpen.heldElapsedMs, 5000, 'released fold covers the full wall gap to the fail-open stamp');
    assert.equal(failOpen.heldMs, 5000);
    const gateDiag = boot.getDiagnostics().imageResources.gate;
    assert.equal(gateDiag.timedOut, true);
    assert.equal(gateDiag.timeouts, 1);
    assert.equal(gateDiag.clockHeld, false, 'fail-open releases the held clock');
    gate.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(new Uint8Array([1]).buffer) });
    await flushAsync();
    const settled = boot.render(5016);
    assert.equal(settled.rendered, true);
    // M763 r2: the 5000ms fail-open fold (offset 5000) rebases the next raw
    // stamp to 16 — game time resumes frozen+16, the 5016ms wall never lands
    // as one delta.
    assert.equal(settled.timestamp, 16, 'game-visible time resumes from the frozen point after the fold');
    assert.deepEqual(seen, [0, 16]);
  } finally {
    boot.dispose();
  }
});

test('m763 boot: invalid holdClockWhileMediaGated values fail closed at factory time', async () => {
  for (const bad of ['yes', 1, {}, []]) {
    const envBundle = createFakeEnv();
    assert.throws(
      () => createAirGameBoot({
        env: envBundle.env,
        baseUrl: BASE,
        options: { html: GATED_HTML, holdClockWhileMediaGated: bad },
      }),
      /holdClockWhileMediaGated must be a boolean/,
      `value ${JSON.stringify(bad)} must be rejected`,
    );
  }
  const envBundle = createFakeEnv();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    options: {
      html: GATED_HTML,
      holdClockWhileMediaGated: false,
      evaluator: createRecordingEvaluator({}).evaluate,
      deps: { createAssembly: createStubAssemblyFactory({}) },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.getDiagnostics().imageResources.gate.holdClock, false);
  } finally {
    boot.dispose();
  }
});
