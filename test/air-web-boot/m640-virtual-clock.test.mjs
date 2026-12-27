// M640 boot virtual clock / animation tick / present / dispose (pure Node):
// - createBootClock: live pass-through vs virtual pinning, monotonic clamp,
//   deliberate scrub via setTime, dispose semantics (M640 r1 contract:
//   post-dispose reads frozen in both modes, live setTime fails closed,
//   any finite tick timestamp incl. negatives passes through verbatim).
// - createFrameQueue: dispose fails registrations closed, drain is inert.
// - createBootPlatform: now() delegates to the supplied clock.
// - Boot integration (stub assembly): render timestamps reach rAF drains,
//   the assembly and present hooks as one instant; virtual mode pins the
//   webhost clock (performance.now) and marks STYLE dirty on any changed
//   dom-ui tick instant (forward advance and rewind scrub alike, asserted
//   through a recording runtime.handleDirty with the root node + STYLE
//   mask delivered before the assembly frame); live mode keeps values and
//   the clean shortcut; dispose tears down clock + queue and fails
//   setVirtualTime closed.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import {
  createBootClock,
  createBootPlatform,
  createFrameQueue,
} from '../../src/air-web-boot/platform.mjs';
import {
  createFakeEnv,
  createFakeHost,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  createStubPresenterFactory,
} from './helpers.mjs';

const BASE = 'https://games.test/game/index.html';
const DOM_HTML = '<html><body><div id="box">hi</div></body></html>';
const CANVAS_HTML = '<html><body><canvas id="game" width="64" height="32"></canvas></body></html>';

test('m640 clock live mode passes the source through and clamps rewinding ticks', () => {
  let source = 100;
  const clock = createBootClock({ now: () => source });
  assert.equal(clock.now(), 100, 'pre-tick reads are a pure pass-through');
  assert.deepEqual(clock.tick(), { timestamp: 100, advanced: true, deltaMs: 0 });
  source = 50;
  assert.equal(clock.now(), 50, 'live reads stay a pure pass-through even after a tick');
  assert.deepEqual(clock.tick(), { timestamp: 100, advanced: false, deltaMs: 0 }, 'source-driven ticks clamp to the last tick instant');
  assert.equal(clock.getStats().clampedTicks, 1);
  source = 160;
  assert.deepEqual(clock.tick(), { timestamp: 160, advanced: true, deltaMs: 60 });
  assert.equal(clock.now(), 160);
});

test('m640 clock virtual mode pins the instant and setTime scrubs backwards', () => {
  let source = 1000;
  const clock = createBootClock({ now: () => source, virtual: true, startTime: 500 });
  assert.equal(clock.isVirtual(), true);
  assert.equal(clock.now(), 500, 'seed wins over the source');
  source = 9999;
  assert.equal(clock.now(), 500, 'virtual reads never consult the source after seeding');
  assert.deepEqual(clock.tick(), { timestamp: 500, advanced: false, deltaMs: 0 });
  assert.deepEqual(clock.tick(640), { timestamp: 640, advanced: true, deltaMs: 140 });
  assert.deepEqual(clock.setTime(200), { timestamp: 200, advanced: false, deltaMs: -440 });
  assert.equal(clock.now(), 200);
  assert.deepEqual(clock.tick(100), { timestamp: 200, advanced: false, deltaMs: 0 }, 'rewinding ticks clamp after a scrub');
  assert.equal(clock.getStats().scrubs, 1);
  assert.throws(() => clock.setTime(-1), RangeError);
  assert.throws(() => clock.setTime(Number.NaN), RangeError);
});

test('m640 clock dispose is idempotent and reads stay available', () => {
  const clock = createBootClock({ now: () => 42 });
  clock.tick(42);
  assert.deepEqual(clock.dispose(), { disposed: true, alreadyDisposed: false });
  assert.deepEqual(clock.dispose(), { disposed: true, alreadyDisposed: true });
  assert.equal(clock.now(), 42, 'now() remains readable for diagnostics');
  assert.throws(() => clock.tick(43), /disposed/);
  assert.throws(() => clock.setTime(43), /disposed/);
  assert.equal(clock.getStats().disposed, true);
});

test('m640 clock post-dispose live now() is frozen at the last instant (r1 P2-2a)', () => {
  let source = 42;
  const clock = createBootClock({ now: () => source });
  clock.tick(42);
  clock.dispose();
  source = 9999;
  assert.equal(clock.now(), 42, 'live post-dispose reads must not follow the source');
  assert.equal(clock.getStats().timestamp, 42, 'diagnostics timestamp freezes with now()');
  assert.equal(clock.getStats().lastTickTimestamp, 42);
  // Dispose before any tick freezes at the final source read, then stops following it.
  const unticked = createBootClock({ now: () => source });
  unticked.dispose();
  source = 7;
  assert.equal(unticked.now(), 9999, 'freeze captures one final read at dispose, never later source movement');
});

test('m640 clock live setTime fails closed without poisoning ticks (r1 P2-2b)', () => {
  let source = 7;
  const clock = createBootClock({ now: () => source });
  assert.throws(() => clock.setTime(1000), /virtual boot clock/);
  assert.equal(clock.now(), 7, 'a rejected scrub must not pin or floor live reads');
  assert.deepEqual(clock.tick(16), { timestamp: 16, advanced: true, deltaMs: 0 }, 'no floor is armed by the rejected scrub');
  assert.equal(clock.getStats().scrubs, 0, 'rejected scrub is not counted');
});

test('m640 clock negative finite tick timestamps pass through verbatim (r1 P2-2c)', () => {
  let source = 55;
  const live = createBootClock({ now: () => source });
  assert.deepEqual(live.tick(-16), { timestamp: -16, advanced: true, deltaMs: 0 }, 'live mode honors a negative first tick like pre-M640 render(ts)');
  source = 100;
  assert.deepEqual(live.tick(), { timestamp: 100, advanced: true, deltaMs: 116 }, 'source-driven tick still follows the source when readable');
  assert.deepEqual(live.tick(-5), { timestamp: 100, advanced: false, deltaMs: 0 }, 'a negative candidate below the established floor clamps like any rewind');
  assert.equal(live.getStats().clampedTicks, 1);

  const virt = createBootClock({ now: () => 100, virtual: true, startTime: 100 });
  virt.tick();
  assert.deepEqual(virt.tick(-5), { timestamp: 100, advanced: false, deltaMs: 0 }, 'virtual mode clamps a negative candidate against the ticked floor');
  const fresh = createBootClock({ now: () => 100, virtual: true, startTime: 100 });
  assert.deepEqual(fresh.tick(-5), { timestamp: -5, advanced: false, deltaMs: -105 }, 'before the first tick the seed does not floor an explicit negative candidate');
});

test('m640 frame queue dispose drops pending callbacks and rejects new ones', () => {
  const queue = createFrameQueue();
  let ran = 0;
  queue.add(() => { ran += 1; });
  assert.deepEqual(queue.dispose(), { disposed: true, alreadyDisposed: false });
  assert.equal(queue.size(), 0);
  assert.deepEqual(queue.drain(16), { drained: 0, invoked: 0, errors: 0 });
  assert.equal(ran, 0, 'pending callbacks never run after dispose');
  assert.throws(() => queue.add(() => {}), /disposed/);
  assert.equal(queue.getStats().disposed, true);
  assert.deepEqual(queue.dispose(), { disposed: true, alreadyDisposed: true });
});

test('m640 boot platform now delegates to the supplied clock', () => {
  const fake = createFakeHost({ startTime: 2000 });
  const clock = createBootClock({ now: () => fake.host.now(), virtual: true, startTime: 123 });
  const queue = createFrameQueue();
  const platform = createBootPlatform(() => fake.host, queue, clock);
  assert.equal(platform.now(), 123, 'clock instant wins over the raw host');
  clock.setTime(456);
  assert.equal(platform.now(), 456);
  const live = createBootPlatform(() => fake.host, createFrameQueue());
  assert.equal(typeof live.now(), 'number', 'without a clock the host value is consulted');
});

function stubBoot(extraOptions = {}, assemblyExtra = {}) {
  const createAssembly = createStubAssemblyFactory(assemblyExtra);
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: DOM_HTML,
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly },
      ...extraOptions,
    },
  });
  return { boot, createAssembly };
}

test('m640 live boot shares one tick instant across rAF, assembly and diagnostics', async () => {
  const { boot, createAssembly } = stubBoot();
  try {
    await boot.init();
    const handle = createAssembly.instances[0];
    const seen = [];
    boot.window.requestAnimationFrame((ts) => seen.push(ts));
    const first = boot.render(16);
    assert.equal(first.timestamp, 16);
    assert.deepEqual(seen, [16], 'game rAF receives the tick instant');
    assert.equal(handle.record.renderFrameCalls.at(-1), 16, 'assembly receives the same instant');
    assert.equal(typeof boot.now(), 'number', 'live reads pass the source through (frame ts does not pin them)');
    assert.equal(boot.getDiagnostics().clock.lastTickTimestamp, 16, 'diagnostics record the tick instant');
    const second = boot.render(8);
    assert.equal(second.timestamp, 16, 'a rewinding caller timestamp is clamped');
    assert.equal(boot.getDiagnostics().clock.clampedTicks, 1);
    assert.equal(boot.getDiagnostics().clock.virtual, false);
  } finally {
    boot.dispose();
  }
});

test('m640 virtual boot pins webhost performance.now and marks style on changed dom-ui ticks (r1 P2-1)', async () => {
  const frameSnapshots = [];
  const { boot, createAssembly } = stubBoot(
    { virtualTime: 1000, mode: 'dom-ui' },
    {
      onRenderFrame(timestamp, handle) {
        // Snapshot delivery at frame time: proves the STYLE mark ran BEFORE
        // the assembly frame, not after it returned.
        frameSnapshots.push({ timestamp, delivered: handle.record.dirtyRecords.slice() });
      },
    },
  );
  try {
    await boot.init();
    const handle = createAssembly.instances[0];
    // The stub assembly has no runtime/styleResolver: attach the production
    // shape (recording runtime + resolver) so the G3 gate is reachable and
    // every dirty delivery is assertable. Without this the gate is blind.
    handle.styleResolver = {};
    handle.record.dirtyRecords = [];
    handle.runtime = {
      handleDirty(records) {
        handle.record.dirtyRecords.push(...records);
      },
    };
    boot.window.performance.now();
    assert.equal(boot.window.performance.now(), 1000, 'webhost performance.now reads the pinned clock');
    assert.equal(boot.now(), 1000);

    const assertStyleMark = (snapshot, label) => {
      assert.equal(snapshot.delivered.length, 1, `${label}: exactly one dirty record delivered before the frame`);
      const [record] = snapshot.delivered;
      assert.equal(record.node, handle.root, `${label}: mark targets the root node`);
      assert.equal(record.mask & DIRTY.STYLE, DIRTY.STYLE, `${label}: STYLE bit set (mask ${record.mask})`);
      assert.equal(record.mask, DIRTY.STYLE, `${label}: STYLE-only mask, no widening`);
    };

    boot.setVirtualTime(1040);
    const advanced = boot.render();
    assert.equal(advanced.timestamp, 1040);
    assert.equal(handle.record.renderFrameCalls.at(-1), 1040);
    assertStyleMark(frameSnapshots.at(-1), 'forward tick 1000->1040');
    assert.equal(boot.window.performance.now(), 1040, 'performance.now follows the scrubbed tick');

    handle.record.dirtyRecords.length = 0;
    const idle = boot.render();
    assert.equal(idle.timestamp, 1040);
    assert.deepEqual(frameSnapshots.at(-1).delivered, [], 'identical-instant idle frame delivers no mark');
    assert.equal(handle.record.dirtyRecords.length, 0);

    boot.setVirtualTime(900);
    const rewound = boot.render();
    assert.equal(rewound.timestamp, 900);
    assertStyleMark(frameSnapshots.at(-1), 'rewind scrub 1040->900');
    assert.equal(handle.record.dirtyRecords.length, 1);
    assert.equal(boot.window.performance.now(), 900, 'performance.now follows the rewound tick');

    const stats = boot.getDiagnostics().clock;
    assert.equal(stats.virtual, true);
    assert.equal(stats.scrubs, 2);
    assert.equal(stats.timestamp, 900);
  } finally {
    boot.dispose();
  }
});

test('m640 virtual canvas2d boot presents at the pinned tick instant', async () => {
  const presenterStub = createStubPresenterFactory();
  const presents = [];
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: CANVAS_HTML,
      evaluator: createRecordingEvaluator().evaluate,
      virtualTime: 2000,
      present(ctx) { presents.push(ctx.timestamp); },
      deps: { createAssembly: createStubAssemblyFactory(), createPresenter: presenterStub },
    },
  });
  try {
    await boot.init();
    boot.render(2040);
    boot.render(2040);
    assert.deepEqual(presents, [2040, 2040], 'each present hook sees the tick instant');
    assert.equal(boot.getDiagnostics().frames.presentedFrames, 2);
    assert.equal(boot.lastFrame.timestamp, 2040);
  } finally {
    boot.dispose();
  }
});

test('m640 dispose tears down clock and queue and fails setVirtualTime closed', async () => {
  const { boot } = stubBoot({ virtualTime: 3000 });
  await boot.init();
  let ran = 0;
  boot.window.requestAnimationFrame(() => { ran += 1; });
  const queue = boot.frameQueue;
  boot.dispose();
  assert.equal(boot.getDiagnostics().clock.disposed, true, 'diagnostics keep the disposed clock snapshot');
  assert.equal(boot.getDiagnostics().frameQueue.disposed, true);
  assert.equal(boot.now(), 3000, 'now() stays readable after dispose');
  assert.equal(boot.getDiagnostics().clock.timestamp, 3000, 'post-dispose diagnostics timestamp is the frozen instant');
  assert.throws(
    () => boot.setVirtualTime(4000),
    (err) => err.code === 'AIR_WEB_BOOT_DISPOSED',
  );
  assert.throws(() => boot.render(4000), (err) => err.code === 'AIR_WEB_BOOT_DISPOSED');
  assert.throws(() => queue.add(() => { ran += 1; }), /disposed/);
  assert.equal(ran, 0, 'queued rAF callbacks never run after dispose');
  assert.equal(boot.dispose().alreadyDisposed, true, 'dispose stays idempotent');
});

test('m640 dispose before any clock use freezes now() and diagnostics (r2 P2-1 residual)', () => {
  let source = 111;
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: DOM_HTML,
      evaluator: createRecordingEvaluator().evaluate,
      now: () => source,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  // No init, no prior now()/tick(): the clock has never been minted.
  boot.dispose();
  source = 9999;
  assert.equal(boot.now(), 111, 'post-dispose now() must not follow the source when dispose preceded clock use');
  const clock = boot.getDiagnostics().clock;
  assert.equal(clock.disposed, true, 'diagnostics must not mint a zombie live clock after dispose');
  assert.equal(clock.timestamp, 111, 'diagnostics timestamp freezes at the dispose-time read');
  assert.equal(clock.ticks, 0);
});

test('m640 live boot setVirtualTime fails closed and negative render stamps pass through (r1 P2-2b/c)', async () => {
  const { boot } = stubBoot();
  try {
    await boot.init();
    assert.equal(boot.getDiagnostics().clock.virtual, false);
    assert.throws(() => boot.setVirtualTime(1000), /virtual boot clock/);
    assert.equal(boot.getDiagnostics().clock.scrubs, 0, 'rejected live scrub is not counted');
    // Pre-M640 render(ts) passed any finite ts through verbatim, negatives included.
    const negative = boot.render(-16);
    assert.equal(negative.timestamp, -16, 'live render(-16) passes the finite negative stamp through');
    assert.equal(boot.lastFrame.timestamp, -16);
  } finally {
    boot.dispose();
  }
});

test('m640 invalid virtualTime and clock options fail closed at factory time', () => {
  assert.throws(
    () => createAirGameBoot({ env: createFakeEnv().env, options: { html: DOM_HTML, virtualTime: -5 } }),
    (err) => err.code === 'AIR_WEB_BOOT_INVALID_OPTIONS',
  );
  assert.throws(
    () => createAirGameBoot({ env: createFakeEnv().env, options: { html: DOM_HTML, virtualTime: 'soon' } }),
    (err) => err.code === 'AIR_WEB_BOOT_INVALID_OPTIONS',
  );
  assert.throws(
    () => createAirGameBoot({ env: createFakeEnv().env, options: { html: DOM_HTML, clock: 7 } }),
    (err) => err.code === 'AIR_WEB_BOOT_INVALID_OPTIONS',
  );
  assert.throws(
    () => createAirGameBoot({ env: createFakeEnv().env, options: { html: DOM_HTML, now: 7 } }),
    (err) => err.code === 'AIR_WEB_BOOT_INVALID_OPTIONS',
  );
});
