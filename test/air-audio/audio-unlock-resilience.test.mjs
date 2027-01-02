import test from 'node:test';
import assert from 'node:assert/strict';
import { createAudioShim } from '../../src/air-audio/shim.mjs';
import { AudioContextShim, HTMLAudioElementShim } from '../../src/air-audio/audio.mjs';
import { AIR_AUDIO_ERROR_CODES as CODES } from '../../src/air-audio/errors.mjs';

function notAllowedError(message = 'play() failed because the user did not interact with the document first') {
  const err = new Error(message);
  err.name = 'NotAllowedError';
  return err;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function flushTicks(n = 5) {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
}

async function withUnhandledTracker(run, { allowUnhandled = false } = {}) {
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    await run(unhandled);
  } finally {
    await flushTicks(8);
    await delay(25);
    process.removeListener('unhandledRejection', onUnhandled);
  }
  if (!allowUnhandled) {
    assert.deepEqual(unhandled, [], 'no unhandled Promise rejections may escape');
  }
}

async function withTimeout(promise, ms, label) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out: ' + label)), ms);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Task 1: audio context creation and unlock / resume on first user gesture
// ---------------------------------------------------------------------------

test('M1061 unsupported environment (no AudioContext on window/env) degrades to clean no-op without throwing', async () => {
  await withUnhandledTracker(async () => {
    const bareWindow = {};
    const Ctor = bareWindow.AudioContext || bareWindow.webkitAudioContext;
    assert.equal(Ctor, undefined, 'bare environment must have no AudioContext');

    const shim = createAudioShim({ env: {} });
    const win = {};
    shim.installOn(win);
    const Installed = win.AudioContext || win.webkitAudioContext;
    assert.equal(typeof Installed, 'function');
    assert.doesNotThrow(() => {
      const ctx = new Installed();
      assert.equal(ctx.state, 'running');
      const p = ctx.resume();
      assert.ok(p && typeof p.then === 'function');
      const src = ctx.createBufferSource();
      src.buffer = ctx.createBuffer(1, 480, 48000);
      src.connect(ctx.destination);
      src.start(0);
      src.stop(0.01);
    });

    // Direct AudioContextShim constructed with an empty environment bag.
    const direct = new AudioContextShim({ env: {} });
    assert.equal(direct.state, 'running');
    await direct.resume();
    const decoded = await direct.decodeAudioData(new ArrayBuffer(32));
    assert.ok(decoded && decoded.duration > 0, 'silent fallback decode resolves a usable buffer');
    await direct.suspend();
    assert.equal(direct.state, 'suspended');
    await direct.resume();
    assert.equal(direct.state, 'running');
    await direct.close();
    assert.equal(direct.state, 'closed');
    direct._dispose();
    shim.dispose();
  });
});

test('M1061 metro-dash style sfx.ensure() repeated calls never create duplicate AudioContexts', async () => {
  await withUnhandledTracker(async () => {
    const shim = createAudioShim({ env: {} });
    const win = {};
    shim.installOn(win);

    let constructions = 0;
    const Base = shim.AudioContext;
    class CountingAudioContext extends Base {
      constructor(...args) {
        super(...args);
        constructions += 1;
      }
    }
    win.AudioContext = CountingAudioContext;

    // Exact shape of games/metro-dash/src/audio.ts ensure(): lazy create once,
    // resume only when suspended, fire-and-forget safe.
    let sfxCtx = null;
    function ensure() {
      if (!sfxCtx) {
        const Ctor2 = win.AudioContext || win.webkitAudioContext;
        if (!Ctor2) return false;
        sfxCtx = new Ctor2();
      }
      if (sfxCtx.state === 'suspended') sfxCtx.resume().catch(() => {});
      return true;
    }

    for (let i = 0; i < 25; i += 1) {
      assert.equal(ensure(), true);
    }
    assert.equal(constructions, 1, 'repeated synchronous ensure() must construct only one AudioContext');
    assert.equal(shim.diagnostics().contextCount, 1, 'shim registry holds exactly one context');
    assert.equal(sfxCtx.state, 'running');
    await sfxCtx.close();
    assert.equal(sfxCtx.state, 'closed');
    shim.dispose();
    assert.equal(shim.disposed, true);
  });
});

test('M1061 suspended context resume: deduped concurrent calls, state flips only on fulfilled promise, retry after NotAllowedError', async () => {
  await withUnhandledTracker(async (unhandled) => {
    const first = deferred();
    let resumeCalls = 0;
    const mockHost = {
      state: 'suspended',
      resume() {
        resumeCalls += 1;
        if (resumeCalls === 1) return first.promise;
        if (resumeCalls === 2) return Promise.reject(notAllowedError());
        this.state = 'running';
        return Promise.resolve();
      },
    };

    const shim = createAudioShim({ env: { nativeAudioContext: mockHost } });
    const ctx = new shim.AudioContext();
    assert.equal(ctx.state, 'suspended', 'initial state reflects suspended host context');

    const states = [];
    ctx.onstatechange = () => states.push(ctx.state);

    const p1 = ctx.resume();
    const p2 = ctx.resume();
    const p3 = ctx.resume();
    assert.equal(resumeCalls, 1, 'concurrent resume() calls must dedupe to a single host resume()');
    assert.equal(p1, p2, 'concurrent resume() returns the in-flight promise');
    assert.equal(ctx.state, 'suspended', 'state must stay suspended while resume promise is pending');
    await flushTicks(3);
    assert.deepEqual(states, [], 'no statechange while resume is pending');

    first.reject(notAllowedError());
    await assert.rejects(p1, (err) => err && err.cause && err.cause.name === 'NotAllowedError');
    await assert.rejects(p3);
    assert.equal(ctx.state, 'suspended', 'state must remain suspended when resume() rejects');
    assert.equal(resumeCalls, 1, 'rejection still used only one host resume()');

    // Second gesture: fire-and-forget callers receive a rejecting promise
    // (fail-closed — no internal `.catch(() => {})` resolves it quietly).
    const p2nd = ctx.resume();
    await assert.rejects(p2nd, (err) => err && err.name === 'AirAudioError'
      && (err.cause?.name === 'NotAllowedError' || err.causeName === 'NotAllowedError'));
    await flushTicks(6);
    await delay(10);
    assert.deepEqual(unhandled, []);
    assert.equal(resumeCalls, 2);
    assert.equal(ctx.state, 'suspended');

    const errsAfterRejects = ctx.getAudioErrors();
    assert.equal(errsAfterRejects.length, 2, 'both host resume rejections recorded');
    assert.equal(errsAfterRejects[0].operation, 'resume');
    assert.equal(errsAfterRejects[0].causeName, 'NotAllowedError');
    assert.equal(typeof errsAfterRejects[0].code, 'string');

    // Third gesture: host resume fulfills. State must not flip synchronously
    // inside resume(), only when the host promise fulfills.
    const p4 = ctx.resume();
    assert.equal(resumeCalls, 3);
    assert.equal(ctx.state, 'suspended', 'state flips on fulfillment microtask, not synchronously inside resume()');
    await p4;
    assert.equal(ctx.state, 'running');
    await flushTicks(4);
    assert.deepEqual(states, ['running']);

    // Already running: further resume() calls do not re-invoke host resume().
    await ctx.resume();
    await ctx.resume();
    assert.equal(resumeCalls, 3, 'no redundant host resume() once running');
    shim.dispose();
  });
});

test('M1061 suspended context via output.sink resume hook: concurrent unlock deduped and rejection leaves state suspended', async () => {
  await withUnhandledTracker(async (unhandled) => {
    const gate = deferred();
    let resumeCalls = 0;
    const sink = {
      state: 'suspended',
      resume() {
        resumeCalls += 1;
        return gate.promise;
      },
    };
    const shim = createAudioShim({ env: {}, output: { sink } });
    const ctx = new shim.AudioContext();
    assert.equal(ctx.state, 'suspended');
    const a = ctx.resume();
    const b = ctx.resume();
    assert.equal(resumeCalls, 1);
    assert.equal(ctx.state, 'suspended');
    gate.reject(notAllowedError('sink resume blocked'));
    await a.catch((err) => assert.equal(err.causeName || err.cause?.name, 'NotAllowedError'));
    await b.catch(() => {});
    assert.equal(ctx.state, 'suspended');
    assert.ok(ctx.getAudioErrors().some((e) => e.operation === 'resume'));
    assert.deepEqual(unhandled, []);
    shim.dispose();
  });
});

// ---------------------------------------------------------------------------
// Task 2: decodeAudioData Promise + callback-style compatibility, settle-once
// ---------------------------------------------------------------------------

test('M1061 decodeAudioData promise-style decoder resolves once and notifies callbacks once', async () => {
  await withUnhandledTracker(async () => {
    let seenArgs = 0;
    const shim = createAudioShim({
      decodeAudioData(data, context) {
        seenArgs = arguments.length;
        return Promise.resolve(context.createBuffer(1, 960, 48000));
      },
    });
    const ctx = new shim.AudioContext();
    let okCount = 0;
    let errCount = 0;
    let cbBuffer = null;
    const result = await ctx.decodeAudioData(new ArrayBuffer(64), (b) => {
      okCount += 1;
      cbBuffer = b;
    }, () => { errCount += 1; });
    assert.ok(result && result.duration === 960 / 48000);
    assert.equal(cbBuffer, result);
    assert.equal(okCount, 1);
    assert.equal(errCount, 0);
    assert.equal(ctx.getDecodes().length, 1);
    assert.equal(shim.diagnostics().decodeFailures, 0);
    void seenArgs;
    shim.dispose();
  });
});

test('M1061 decodeAudioData callback-only legacy mock returning undefined resolves via success callback', async () => {
  await withUnhandledTracker(async () => {
    const decodedShape = {
      duration: 0.25,
      sampleRate: 48000,
      numberOfChannels: 1,
      getChannelData() { return new Float32Array(12000); },
    };
    let sawSuccessFn = false;
    let sawErrorFn = false;
    let receiver = null;

    // Classic WebKit/legacy Safari signature: (data, success, error) -> undefined.
    const env = {
      decodeAudioData(data, success, error) {
        receiver = this;
        assert.equal(typeof data.byteLength, 'number');
        sawSuccessFn = typeof success === 'function';
        sawErrorFn = typeof error === 'function';
        setTimeout(() => {
          success(decodedShape);
          success(decodedShape); // buggy double-callback must be ignored
        }, 5);
        return undefined;
      },
    };
    assert.equal(env.decodeAudioData.length, 3);

    const shim = createAudioShim({ env });
    const ctx = new shim.AudioContext();
    const callbackResults = [];
    const errResults = [];
    const p = ctx.decodeAudioData(
      new ArrayBuffer(128),
      (buf) => callbackResults.push(buf),
      (err) => errResults.push(err),
    );
    assert.ok(p && typeof p.then === 'function', 'must return a real Promise even when underlying returns undefined');

    const buffer = await withTimeout(p, 1000, 'callback-only decode promise');
    await flushTicks(5);
    assert.equal(sawSuccessFn, true, 'success callback passed into legacy decoder');
    assert.equal(sawErrorFn, true, 'error callback passed into legacy decoder');
    assert.equal(receiver, env, 'env decoder receiver preserved');
    assert.ok(buffer && Math.abs(buffer.duration - 0.25) < 1e-9, 'promise resolved with decoded buffer');
    assert.equal(callbackResults.length, 1, 'caller success callback invoked exactly once despite double underlying callback');
    assert.equal(callbackResults[0], buffer);
    assert.deepEqual(errResults, []);
    assert.equal(ctx.getDecodes().length, 1, 'decode recorded once');
    assert.equal(ctx._buffers.filter((b) => b === buffer).length, 1);
    shim.dispose();
  });
});

test('M1061 decodeAudioData 2-arg legacy callback-only mock (data, success) resolves without hanging', async () => {
  await withUnhandledTracker(async () => {
    const shim = createAudioShim({
      decodeAudioData(data, done) {
        queueMicrotask(() => done({ duration: 0.5, sampleRate: 24000 }));
        // implicit undefined return
      },
    });
    const ctx = new shim.AudioContext();
    const buf = await withTimeout(ctx.decodeAudioData(new ArrayBuffer(10)), 1000, '2-arg callback decode');
    assert.equal(buf.sampleRate, 24000);
    assert.equal(buf.duration, 0.5);
    shim.dispose();
  });
});

test('M1061 decodeAudioData callback-only error callback rejects Promise and callback-only caller never leaks unhandledRejection', async () => {
  await withUnhandledTracker(async (unhandled) => {
    const cause = new Error('EncodingError: Unable to decode audio data');
    cause.name = 'EncodingError';
    const shim = createAudioShim({
      decodeAudioData(data, success, fail) {
        setTimeout(() => {
          fail(cause);
          fail(cause);
        }, 5);
      },
    });
    const ctx = new shim.AudioContext();

    // 1) Modern promise consumer awaiting rejection.
    await assert.rejects(
      withTimeout(ctx.decodeAudioData(new ArrayBuffer(16)), 1000, 'legacy decode error'),
      (err) => err && err.code === CODES.DECODE_FAILED
        && err.name === 'AirAudioError'
        && err.cause === cause,
    );

    // 2) Legacy Three.js AudioLoader consumer: errorCallback only, returned
    // Promise ignored entirely. Must still call errorCallback once and leave
    // zero unhandled rejections.
    const seen = [];
    assert.doesNotThrow(() => {
      ctx.decodeAudioData(new ArrayBuffer(16), null, (err) => {
        seen.push({ code: err.code, cause: err.cause });
      });
    });
    await delay(30);
    assert.deepEqual(unhandled, []);
    assert.equal(seen.length, 1, 'errorCallback invoked exactly once even when underlying error callback fires twice');
    assert.equal(seen[0].code, CODES.DECODE_FAILED);
    assert.equal(seen[0].cause, cause);
    assert.equal(shim.diagnostics().decodeFailures, 2, 'each failed decode counted once');
    assert.equal(ctx.getDecodes().length, 0);
    assert.ok(ctx.getAudioErrors().some((e) => e.operation === 'decodeAudioData'));
    shim.dispose();
  });
});

test('M1061 decodeAudioData hybrid double-signal (callback + promise) settles once in every interleaving', async () => {
  await withUnhandledTracker(async (unhandled) => {
    // A) Sync success callback + rejecting promise later: first settle wins,
    // late rejection must be absorbed (no unhandledRejection, no errorCallback).
    const bufA = { duration: 1, getChannelData: () => new Float32Array(10) };
    let lateRejectRuns = 0;
    const shimA = createAudioShim({
      decodeAudioData(data, success, fail) {
        setTimeout(() => {
          success(bufA);
          Promise.reject(new Error('late promise rejection after callback')).catch(() => {
            lateRejectRuns += 1;
          });
        }, 1);
        return new Promise((_, reject) => {
          setTimeout(() => reject(new Error('promise rejects after callback won')), 20);
        });
      },
    });
    const ctxA = new shimA.AudioContext();
    let okA = 0;
    let errA = 0;
    const gotA = await withTimeout(
      ctxA.decodeAudioData(new ArrayBuffer(8), () => { okA += 1; }, () => { errA += 1; }),
      1000,
      'hybrid A',
    );
    await delay(40);
    assert.equal(gotA.duration, 1);
    assert.equal(okA, 1);
    assert.equal(errA, 0);
    assert.equal(ctxA.getDecodes().length, 1);
    assert.equal(shimA.diagnostics().decodeFailures, 0);
    assert.ok(lateRejectRuns <= 1);
    assert.deepEqual(unhandled, []);
    shimA.dispose();

    // B) Callback error fires AND returned Promise also rejects: errorCallback
    // once, returned promise rejects once, decodeFailures increments once.
    const shimB = createAudioShim({
      decodeAudioData(data, success, fail) {
        queueMicrotask(() => fail(new Error('cb failure')));
        return Promise.reject(new Error('promise failure'));
      },
    });
    const ctxB = new shimB.AudioContext();
    let errB = 0;
    let lastErrB = null;
    await assert.rejects(
      ctxB.decodeAudioData(new ArrayBuffer(8), null, (e) => { errB += 1; lastErrB = e; }),
      (e) => e && e.code === CODES.DECODE_FAILED,
    );
    await delay(20);
    assert.equal(errB, 1);
    assert.equal(lastErrB.code, CODES.DECODE_FAILED);
    assert.equal(shimB.diagnostics().decodeFailures, 1);
    shimB.dispose();

    // C) Promise resolves first and a stale callback fires afterwards:
    // promise value wins, successCallback runs once only.
    let savedSuccess = null;
    const shimC = createAudioShim({
      decodeAudioData(data, success) {
        savedSuccess = success;
        return Promise.resolve({ duration: 2, sampleRate: 44100 });
      },
    });
    const ctxC = new shimC.AudioContext();
    let okC = 0;
    const gotC = await ctxC.decodeAudioData(new ArrayBuffer(8), () => { okC += 1; });
    if (typeof savedSuccess === 'function') savedSuccess({ duration: 99 });
    await flushTicks(4);
    assert.equal(gotC.duration, 2);
    assert.equal(okC, 1, 'late stale callback after promise resolution is ignored');
    assert.equal(ctxC.getDecodes().length, 1);
    shimC.dispose();
  });
});

test('M1061 decodeAudioData callback-only decoder that never calls back times out cleanly instead of hanging forever', async () => {
  await withUnhandledTracker(async (unhandled) => {
    const env = {
      decodeTimeoutMs: 25,
      decodeAudioData(data, success, fail) {
        return undefined; // never invokes callbacks
      },
    };
    const ctx = new AudioContextShim({ env });
    let cbErr = null;
    await assert.rejects(
      withTimeout(ctx.decodeAudioData(new ArrayBuffer(12), null, (e) => { cbErr = e; }), 1000, 'timeout guard'),
      (err) => err && err.code === CODES.DECODE_FAILED,
    );
    assert.ok(cbErr && cbErr.code === CODES.DECODE_FAILED, 'timeout surfaces through errorCallback too');
    assert.equal(ctx._decodeFailures, 1);
    ctx._dispose();
    assert.deepEqual(unhandled, []);
  });
});

test('M1061 decodeAudioData synchronous throw in legacy decoder fails via rejection + errorCallback without sync throw', async () => {
  await withUnhandledTracker(async () => {
    const shim = createAudioShim({
      decodeAudioData(data, success, fail) {
        throw new Error('sync decoder explosion');
      },
    });
    const ctx = new shim.AudioContext();
    let p = null;
    assert.doesNotThrow(() => {
      p = ctx.decodeAudioData(new ArrayBuffer(8), null, () => {});
    });
    await assert.rejects(p, (err) => err.code === CODES.DECODE_FAILED && /sync decoder explosion/.test(err.message));
    shim.dispose();
  });
});

// ---------------------------------------------------------------------------
// Task 2 & 3: play()/start()/stop() errors and autoplay NotAllowedError rejection
// ---------------------------------------------------------------------------

test('M1061 sink play() / start() returning rejecting NotAllowedError Promise never causes unhandledRejection or crashes game loop', async () => {
  await withUnhandledTracker(async (unhandled) => {
    let playAttempts = 0;
    const sink = {
      play() {
        playAttempts += 1;
        return Promise.reject(notAllowedError('The play() request was interrupted'));
      },
      onBufferSourceStop() {
        return Promise.reject(notAllowedError('stop rejected'));
      },
    };
    const shim = createAudioShim({ env: {}, output: { sink } });
    const ctx = new shim.AudioContext();
    const buffer = await ctx.decodeAudioData(new ArrayBuffer(400));

    // Game hit handler running synchronously inside a rAF/tick loop.
    function playHit() {
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const gain = ctx.createGain();
      gain.gain.value = 0.5;
      src.connect(gain).connect(ctx.destination);
      src.start(ctx.currentTime);
      src.stop(ctx.currentTime + 0.08);
      gain.disconnect();
    }

    for (let frame = 0; frame < 30; frame += 1) {
      assert.doesNotThrow(() => playHit(), 'play loop must never throw synchronously');
      if (frame % 5 === 0) await flushTicks(2);
    }
    await delay(40);

    assert.equal(playAttempts, 30);
    assert.deepEqual(unhandled, [], 'autoplay NotAllowedError rejections must never surface as unhandledRejection');
    const errs = ctx.getAudioErrors();
    assert.ok(errs.length >= 30, 'structured audio errors recorded for failed host play attempts');
    assert.equal(errs[0].operation, 'play');
    assert.equal(errs[0].causeName, 'NotAllowedError');
    assert.equal(typeof errs[0].code, 'string');
    assert.ok(errs.length <= 64, 'error log is bounded');

    // Context and game loop remain fully functional after failures.
    const osc = ctx.createOscillator();
    osc.connect(ctx.destination);
    osc.start(0);
    osc.stop(0.05);
    await flushTicks();
    shim.dispose();
  });
});

test('M1061 source.start() / play() throwing synchronously in host sink hooks is caught, recorded, and never crashes game loop', async () => {
  await withUnhandledTracker(async (unhandled) => {
    let hostStarts = 0;
    const sink = {
      onBufferSourceStart(node) {
        hostStarts += 1;
        // Mimic a native host source.start() throwing InvalidStateError.
        const err = new Error('cannot call start more than once');
        err.name = 'InvalidStateError';
        throw err;
      },
      onOscillatorStart() {
        throw notAllowedError('oscillator start blocked');
      },
    };
    const shim = createAudioShim({ env: {}, output: { sink } });
    const ctx = new shim.AudioContext();
    const buffer = ctx.createBuffer(1, 100, 48000);

    for (let i = 0; i < 10; i += 1) {
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(ctx.destination);
      assert.doesNotThrow(() => src.start(0));
      assert.doesNotThrow(() => src.stop(0.05));
    }
    assert.doesNotThrow(() => {
      const osc = ctx.createOscillator();
      osc.start(0);
    });
    await delay(20);
    assert.equal(hostStarts, 10);
    assert.deepEqual(unhandled, []);
    const errs = ctx.getAudioErrors();
    assert.equal(errs.filter((e) => e.operation === 'bufferSource.start').length, 10);
    assert.equal(errs.find((e) => e.operation === 'bufferSource.start').causeName, 'InvalidStateError');
    assert.equal(errs.find((e) => e.operation === 'oscillator.start').causeName, 'NotAllowedError');
    shim.dispose();
  });
});

test('M1061 sink stop/start/resume/statechange/onParam Promise rejections are all absorbed without unhandledRejection', async () => {
  await withUnhandledTracker(async (unhandled) => {
    const sink = {
      onConnect() { return Promise.reject(notAllowedError('connect')); },
      onDisconnect() { return Promise.reject(notAllowedError('disconnect')); },
      onParam() { return Promise.reject(notAllowedError('param')); },
      onParamEvent() { return Promise.reject(notAllowedError('paramEvent')); },
      onStateChange() { return Promise.reject(notAllowedError('state')); },
      onOscillatorStop() { return Promise.reject(notAllowedError('oscStop')); },
    };
    const shim = createAudioShim({ env: {}, output: { sink } });
    const ctx = new shim.AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    gain.connect(ctx.destination);
    osc.connect(gain);
    gain.gain.value = 0.4;
    gain.gain.setValueAtTime(0.6, 0);
    osc.start(0);
    osc.stop(0.01);
    gain.disconnect();
    await ctx.suspend();
    await ctx.resume();
    await delay(25);
    assert.deepEqual(unhandled, []);
    shim.dispose();
  });
});

test('M1061 HTMLAudioElementShim play() with host play() throwing sync or rejecting NotAllowedError rejects typed errors fail-closed', async () => {
  const silent = new HTMLAudioElementShim({}, 'sfx.mp3');
  await silent.play();

  const syncBoom = new HTMLAudioElementShim({
    hostMedia: {
      play() { throw new Error('host media sync failure'); },
    },
  }, 'a.mp3');
  const pSync = syncBoom.play();
  assert.ok(pSync && typeof pSync.then === 'function');
  await assert.rejects(pSync, (err) => err && err.name === 'AirAudioError'
    && err.code === CODES.INVALID_STATE && /host media sync failure/.test(err.message));
  assert.equal(syncBoom.getAudioErrors().length, 1);
  assert.equal(syncBoom.getAudioErrors()[0].operation, 'play');
  assert.ok(syncBoom.error && syncBoom.error.code === CODES.INVALID_STATE);

  const rejectMedia = new HTMLAudioElementShim({
    hostMedia: {
      play() { return Promise.reject(notAllowedError('media autoplay blocked')); },
    },
  }, 'b.mp3');
  await assert.rejects(rejectMedia.play(), (err) => err && err.name === 'AirAudioError'
    && err.code === CODES.INVALID_STATE && err.cause?.name === 'NotAllowedError');

  // Every play() call returns its own rejecting promise (never a pre-caught
  // promise that resolves quietly via an internal `.catch(() => {})`).
  const branchResults = await Promise.all([
    rejectMedia.play().then(() => 'resolved', (err) => err),
    rejectMedia.play().then(() => 'resolved', (err) => err),
    rejectMedia.play().then(() => 'resolved', (err) => err),
  ]);
  assert.ok(branchResults.every((r) => r !== 'resolved' && r.name === 'AirAudioError'),
    'all concurrent rejected play() promises reject typed AirAudioError');
  assert.equal(rejectMedia.getAudioErrors().length, 4);
  assert.equal(rejectMedia.getAudioErrors().at(-1).causeName, 'NotAllowedError');
  assert.equal(rejectMedia.error.causeName || rejectMedia.error.cause.name, 'NotAllowedError');
});

test('M1061 decodeAudioData (data, context) shim hook resolving undefined still fails fast as DECODE_FAILED', async () => {
  await withUnhandledTracker(async () => {
    const shim = createAudioShim({
      decodeAudioData(data, context) {
        assert.equal(typeof context.createBuffer, 'function');
        return Promise.resolve(undefined);
      },
    });
    const ctx = new shim.AudioContext();
    const start = Date.now();
    await assert.rejects(ctx.decodeAudioData(new ArrayBuffer(8)), (err) => err.code === CODES.DECODE_FAILED);
    assert.ok(Date.now() - start < 1000, 'invalid undefined return from context hook fails fast');
    shim.dispose();
  });
});

test('M1061 late host resume fulfillment after a subsequent suspend() never clobbers suspended state', async () => {
  await withUnhandledTracker(async () => {
    const slowResume = deferred();
    let resumeCalls = 0;
    const host = {
      state: 'suspended',
      resume() {
        resumeCalls += 1;
        return slowResume.promise;
      },
    };
    const ctx = new AudioContextShim({ env: { nativeAudioContext: host }, initialState: 'suspended' });
    const pResume = ctx.resume();
    assert.equal(resumeCalls, 1);
    const pSuspend = ctx.suspend();
    await pSuspend;
    slowResume.resolve();
    await pResume;
    await flushTicks(4);
    assert.equal(ctx.state, 'suspended', 'stale resume fulfillment must not override a later suspend()');
    ctx._dispose();
  });
});

test('M1061 sfx end-to-end: suspend -> concurrent ensure/unlock -> callback decode -> rapid SFX hits with autoplay rejections -> dispose', async () => {
  await withUnhandledTracker(async (unhandled) => {
    let hostResumeCalls = 0;
    const host = {
      state: 'suspended',
      resume() {
        hostResumeCalls += 1;
        return new Promise((resolve) => {
          setTimeout(() => {
            host.state = 'running';
            resolve();
          }, 5);
        });
      },
      decodeAudioData(data, ok) {
        setTimeout(() => ok({ duration: 0.2, sampleRate: 48000 }), 2);
      },
    };
    const sink = {
      play() {
        return Promise.reject(notAllowedError('autoplay policy'));
      },
    };
    const shim = createAudioShim({
      env: { nativeAudioContext: host },
      output: { sink },
    });
    const win = {};
    shim.installOn(win);

    let sfxCtx = null;
    const sfx = {
      ensure() {
        if (!sfxCtx) {
          const Ctor = win.AudioContext || win.webkitAudioContext;
          if (!Ctor) return Promise.resolve(false);
          sfxCtx = new Ctor();
        }
        if (sfxCtx.state === 'suspended') {
          return sfxCtx.resume().then(() => true, () => false);
        }
        return Promise.resolve(true);
      },
      playHit() {
        if (!sfxCtx || sfxCtx.state === 'closed' || !hitBuffer) return;
        const src = sfxCtx.createBufferSource();
        src.buffer = hitBuffer;
        const gain = sfxCtx.createGain();
        src.connect(gain).connect(sfxCtx.destination);
        src.start(sfxCtx.currentTime);
        src.stop(sfxCtx.currentTime + 0.1);
      },
    };

    // Start button click handler + pointerdown handler + touchstart all fire
    // in the same tick.
    const results = await Promise.all([sfx.ensure(), sfx.ensure(), sfx.ensure(), sfx.ensure()]);
    assert.deepEqual(results, [true, true, true, true]);
    assert.equal(hostResumeCalls, 1, 'concurrent ensure() resume deduped to a single host resume()');
    assert.equal(sfxCtx.state, 'running');
    assert.equal(shim.diagnostics().contextCount, 1);

    let hitBuffer = null;
    sfxCtx.decodeAudioData(new ArrayBuffer(64), (buf) => {
      if (buf && buf.duration > 0) hitBuffer = buf;
    });
    await delay(20);
    assert.ok(hitBuffer && hitBuffer.duration > 0, 'callback decode populated the SFX buffer');

    // Re-suspend and force autoplay rejection on next ensure, then play hits
    // in the game loop anyway.
    host.resume = () => Promise.reject(notAllowedError());
    await sfxCtx.suspend();
    const ok = await sfx.ensure();
    assert.equal(ok, false, 'ensure() resolves false quietly when unlock is rejected');
    assert.equal(sfxCtx.state, 'suspended');
    for (let i = 0; i < 20; i += 1) {
      assert.doesNotThrow(() => sfx.playHit());
    }
    await delay(25);
    assert.deepEqual(unhandled, []);
    assert.ok(sfxCtx.getAudioErrors().length > 0);

    // Also exercise a host sink play(node, info) that forwards to a native
    // AudioBufferSourceNode.start() throwing synchronously (e.g. autoplay /
    // InvalidStateError): caught and recorded without crashing the caller.
    const nativeSource = {
      start() { throw new Error('native source.start threw'); },
    };
    const throwingSink = {
      play(_node, _info) { nativeSource.start(); },
    };
    const shim2 = createAudioShim({ env: {}, output: { sink: throwingSink } });
    const ctx2 = new shim2.AudioContext();
    const s2 = ctx2.createBufferSource();
    s2.buffer = ctx2.createBuffer(1, 100, 48000);
    assert.doesNotThrow(() => s2.start(0));
    await delay(10);
    assert.ok(ctx2.getAudioErrors().some((e) => e.operation === 'play' && /native source\.start threw/.test(e.message)));
    shim2.dispose();

    shim.dispose();
    assert.doesNotThrow(() => sfx.playHit(), 'after dispose, sfx must no-op cleanly on closed context');
  });
});

test('M1061 P1-1 never-settling host resume() times out and later user gestures retry host resume()', async () => {
  await withUnhandledTracker(async (unhandled) => {
    let hostCalls = 0;
    const host = {
      state: 'suspended',
      resume() {
        hostCalls += 1;
        if (hostCalls === 1) return new Promise(() => {});
        this.state = 'running';
        return Promise.resolve();
      },
    };
    const ctx = new AudioContextShim({
      env: { nativeAudioContext: host },
      initialState: 'suspended',
      resumeTimeoutMs: 40,
    });

    const p1 = ctx.resume();
    assert.equal(hostCalls, 1);
    assert.equal(ctx._resumeInFlight && ctx._resumeInFlight.promise, p1);
    await assert.rejects(withTimeout(p1, 500, 'hung host resume timeout'),
      (err) => err && err.code === CODES.INVALID_STATE && err.causeName === 'TimeoutError');
    assert.equal(ctx.state, 'suspended', 'timed-out resume must not flip state to running');
    assert.equal(ctx._resumeInFlight, null, 'timed-out resume must clear _resumeInFlight slot');
    assert.ok(ctx.getAudioErrors().some((e) => e.operation === 'resume' && e.causeName === 'TimeoutError' && /timed out/.test(e.message)),
      'timeout recorded as structured resume error');

    const p2 = ctx.resume();
    assert.equal(hostCalls, 2, 'later user gesture must call host resume() again after timeout');
    await withTimeout(p2, 500, 'second gesture resume');
    assert.equal(ctx.state, 'running');
    await delay(60);
    assert.equal(ctx.state, 'running');
    assert.deepEqual(unhandled, []);
    ctx._dispose();
  });
});

test('M1061 P1-1 resume -> suspend -> resume race starts fresh host resume and ignores stale epoch fulfillment', async () => {
  await withUnhandledTracker(async (unhandled) => {
    const first = deferred();
    const second = deferred();
    let hostCalls = 0;
    let suspendCalls = 0;
    const host = {
      state: 'suspended',
      resume() {
        hostCalls += 1;
        return hostCalls === 1 ? first.promise : second.promise;
      },
      suspend() {
        suspendCalls += 1;
        this.state = 'suspended';
        return Promise.resolve();
      },
    };
    const ctx = new AudioContextShim({ env: { nativeAudioContext: host }, initialState: 'suspended' });

    const p1 = ctx.resume();
    const p1Duplicate = ctx.resume();
    assert.equal(hostCalls, 1);
    assert.equal(p1, p1Duplicate);

    await ctx.suspend();
    assert.equal(suspendCalls, 1);
    assert.equal(ctx._resumeInFlight, null, 'suspend() must clear _resumeInFlight');

    const p2 = ctx.resume();
    assert.equal(hostCalls, 2, 'post-suspend resume must call host resume() again, not dedupe to stale promise');
    assert.notEqual(p2, p1);
    assert.equal(ctx.state, 'suspended');

    first.resolve();
    await withTimeout(p1, 200, 'first resume settles');
    await flushTicks(4);
    assert.equal(ctx.state, 'suspended', 'stale epoch fulfillment must not flip state to running');

    host.state = 'running';
    second.resolve();
    await withTimeout(p2, 200, 'second resume settles');
    await flushTicks(4);
    assert.equal(ctx.state, 'running', 'new-epoch host resume fulfillment unlocks the context');
    assert.deepEqual(unhandled, []);
    ctx._dispose();
  });
});

test('M1061 P1-1 never-settling host resume followed immediately by suspend -> resume without waiting settles cleanly', async () => {
  await withUnhandledTracker(async (unhandled) => {
    let hostCalls = 0;
    const host = {
      state: 'suspended',
      resume() {
        hostCalls += 1;
        if (hostCalls === 1) return new Promise(() => {});
        this.state = 'running';
        return Promise.resolve();
      },
    };
    const ctx = new AudioContextShim({ env: { nativeAudioContext: host }, initialState: 'suspended' });
    void ctx.resume();
    await delay(5);
    await ctx.suspend();
    assert.equal(ctx.state, 'suspended');
    await withTimeout(ctx.resume(), 500, 'post-suspend gesture resume');
    assert.equal(ctx.state, 'running');
    assert.equal(hostCalls, 2, 'host resume retried on post-suspend gesture even though first never settled');
    ctx._dispose();
  });
});

test('M1061 P1-1 close() invalidates in-flight resume epoch so late fulfillment cannot reopen closed context', async () => {
  await withUnhandledTracker(async (unhandled) => {
    const gate = deferred();
    let resumeCalls = 0;
    const host = {
      state: 'suspended',
      resume() {
        resumeCalls += 1;
        return gate.promise;
      },
    };
    const ctx = new AudioContextShim({ env: { nativeAudioContext: host }, initialState: 'suspended' });
    const p1 = ctx.resume();
    await ctx.close();
    assert.equal(ctx.state, 'closed');
    assert.equal(ctx._resumeInFlight, null);
    gate.resolve();
    await p1;
    await flushTicks(4);
    assert.equal(ctx.state, 'closed', 'late resume fulfillment after close() must not change closed state');
    await assert.rejects(ctx.resume(), (err) => err.code === CODES.CLOSED);
    assert.equal(resumeCalls, 1);
    assert.deepEqual(unhandled, []);
    ctx._dispose();
  });
});
