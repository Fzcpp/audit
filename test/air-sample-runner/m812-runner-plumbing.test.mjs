// M812: sample-runner plumbing for the M763 held clock and the M736-B3 audio
// default. Until this mission the runner exposed neither:
//   - `holdClockWhileMediaGated` (M763 boot option) had zero runner plumbing —
//     no CLI flag, no runner-page query, no `bootSampleInPage` forwarding, and
//     the shaped report dropped the gate's held-clock fields entirely.
//   - the WebAudio shim (`options.audio` / `options.installAudio` in
//     air-web-boot) was never installed by the sample runner, so games that
//     touch `AudioContext` at boot ran without one under the runner.
// These tests pin the plumbing end to end (CLI -> runner URL -> runner page
// config -> browser-boot forwarding -> poll/report shaping) plus the
// recorded-only diagnostics blocks (`diagnostics.audio`, `diagnostics.clockHold`,
// gate held fields). No Chrome is launched; the boot factory is faked.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  bootSampleInPage,
} from '../../tools/air-sample-runner/browser-boot.mjs';
import {
  renderRunnerPage,
  resolveRunnerConfig,
} from '../../tools/air-sample-runner/runner-page.mjs';
import {
  buildRunnerUrl,
  buildSampleReport,
  formatSampleHelp,
  parseSampleArgs,
  parseSamplePollValue,
  shapeDiagnosticsSummary,
} from '../../tools/air-sample-runner/run-sample.mjs';
import {
  createFakeBootFactory,
  createFakePageGlobals,
  makePassingProbe,
  makePassingSample,
  makePassingScreenshotBytes,
} from './fixtures.mjs';

async function bootWith(createBoot, extraOptions = {}) {
  const { globals, drainRaf } = createFakePageGlobals();
  const promise = bootSampleInPage({
    globals,
    baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
    createBoot,
    shaperWasmBytes: new Uint8Array([1]),
    minFrames: 3,
    timeoutMs: 5000,
    ...extraOptions,
  });
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 50 && !settled; i += 1) {
    drainRaf(1000 + i);
    await new Promise((r) => setTimeout(r, 0));
  }
  const { sample } = await promise;
  return { sample, globals };
}

test('m812 cli: --hold-clock / --no-hold-clock and --audio / --no-audio parse as booleans and stay off the next argument', () => {
  assert.equal(parseSampleArgs(['--hold-clock']).holdClockWhileMediaGated, true);
  assert.equal(parseSampleArgs(['--no-hold-clock']).holdClockWhileMediaGated, false);
  assert.equal(parseSampleArgs(['--audio']).audio, true);
  assert.equal(parseSampleArgs(['--no-audio']).audio, false);
  // Bare value-flags consume nothing: the following arg is parsed on its own.
  const opts = parseSampleArgs(['--hold-clock', '--game', 'fruit-ninja', '--no-audio']);
  assert.equal(opts.holdClockWhileMediaGated, true);
  assert.equal(opts.gameId, 'fruit-ninja');
  assert.equal(opts.audio, false);
  // Last flag wins, mirroring the other boolean runner flags.
  assert.equal(parseSampleArgs(['--hold-clock', '--no-hold-clock']).holdClockWhileMediaGated, false);
  assert.equal(parseSampleArgs(['--no-audio', '--audio']).audio, true);
  // Unset stays unset (defaults resolve downstream, not at parse time).
  const bare = parseSampleArgs([]);
  assert.equal(bare.holdClockWhileMediaGated, undefined);
  assert.equal(bare.audio, undefined);
  // A stray value after a bare flag is a positional (out-alias), never swallowed.
  assert.deepEqual(parseSampleArgs(['--hold-clock', 'true']).positional, ['true']);
  assert.match(formatSampleHelp(), /--hold-clock/);
  assert.match(formatSampleHelp(), /--no-audio/);
});

test('m812 runner url: hold-clock=1 only when requested; audio=0 only on explicit opt-out', () => {
  const base = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker' });
  assert.ok(!base.includes('hold-clock'), base);
  assert.ok(!base.includes('audio='), base);

  const held = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', holdClockWhileMediaGated: true });
  assert.ok(held.includes('hold-clock=1'), held);

  const heldOff = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', holdClockWhileMediaGated: false });
  assert.ok(!heldOff.includes('hold-clock'), heldOff);

  const silent = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', audio: false });
  assert.ok(silent.includes('audio=0'), silent);

  const loud = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', audio: true });
  assert.ok(!loud.includes('audio='), loud);
});

test('m812 runner page: hold-clock/audio query resolve into the boot config with safe defaults', () => {
  const baseCfg = resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: {} });
  assert.equal(baseCfg.holdClockWhileMediaGated, false);
  assert.equal(baseCfg.audio, true);

  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { 'hold-clock': '1' } }).holdClockWhileMediaGated, true);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { 'hold-clock': 'true' } }).holdClockWhileMediaGated, true);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { 'hold-clock': '0' } }).holdClockWhileMediaGated, false);
  // Junk / bare-flag values never enable (explicit-value opt-in only).
  for (const junk of ['yes-please', '', '2', true]) {
    assert.equal(
      resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { 'hold-clock': junk } }).holdClockWhileMediaGated,
      false,
      `hold-clock=${JSON.stringify(junk)}`,
    );
  }

  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { audio: '0' } }).audio, false);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { audio: 'false' } }).audio, false);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { audio: '1' } }).audio, true);
  // Junk never disables (explicit-value opt-out only).
  for (const junk of ['maybe', '', 0]) {
    assert.equal(
      resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { audio: junk } }).audio,
      true,
      `audio=${JSON.stringify(junk)}`,
    );
  }

  const heldHtml = renderRunnerPage({ gameId: 'brick-breaker', baseUrl: 'http://127.0.0.1:1', query: { 'hold-clock': '1', audio: '0' } });
  assert.ok(heldHtml.includes('"holdClockWhileMediaGated":true'), heldHtml);
  assert.ok(heldHtml.includes('"audio":false'), heldHtml);

  const defaultHtml = renderRunnerPage({ gameId: 'brick-breaker', baseUrl: 'http://127.0.0.1:1', query: {} });
  assert.ok(defaultHtml.includes('"holdClockWhileMediaGated":false'), defaultHtml);
  assert.ok(defaultHtml.includes('"audio":true'), defaultHtml);
});

test('m812 browser-boot: audio shim is requested by default (audio:true) and recorded on the sample', async () => {
  const createBoot = createFakeBootFactory({ frames: 5 });
  const { sample } = await bootWith(createBoot);
  assert.equal(createBoot.calls[0].options.audio, true);
  assert.equal(sample.audioRequested, true);
  assert.deepEqual(sample.bootOptions, { holdClockWhileMediaGated: false });
  // The default never clobbers runner-owned boot keys.
  assert.equal(createBoot.calls[0].options.scriptErrors, 'throw');
});

test('m812 browser-boot: explicit audio opt-outs win (false, enabled:false object) and objects forward verbatim', async () => {
  for (const [request, expectedRequested] of [
    [false, false],
    [{ enabled: false }, false],
    [{ install: false }, false],
    [{ sampleRate: 44100 }, true],
    [true, true],
  ]) {
    const createBoot = createFakeBootFactory({ frames: 5 });
    const { sample } = await bootWith(createBoot, { audio: request });
    assert.equal(sample.audioRequested, expectedRequested, JSON.stringify(request));
    assert.equal(sample.bootOptions.audio, request);
    if (request === false) {
      assert.equal(createBoot.calls[0].options.audio, false);
    } else {
      assert.deepEqual(createBoot.calls[0].options.audio, request);
    }
  }
});

test('m812 browser-boot: explicit bootOptions.audio / installAudio win over the top-level request and the default', async () => {
  // bootOptions.audio false beats a top-level true request.
  const first = createFakeBootFactory({ frames: 5 });
  const r1 = await bootWith(first, { audio: true, bootOptions: { audio: false } });
  assert.equal(first.calls[0].options.audio, false);
  assert.equal(r1.sample.audioRequested, false);
  assert.equal(r1.sample.bootOptions.audio, false);

  // bootOptions.installAudio object beats the default true and forwards untouched.
  const shimOptions = { sampleRate: 22050 };
  const second = createFakeBootFactory({ frames: 5 });
  const r2 = await bootWith(second, { bootOptions: { installAudio: shimOptions } });
  assert.deepEqual(second.calls[0].options.installAudio, shimOptions);
  assert.equal(second.calls[0].options.audio, undefined);
  assert.equal(r2.sample.audioRequested, true);
  assert.deepEqual(r2.sample.bootOptions.audio, shimOptions);
});

test('m812 browser-boot: holdClockWhileMediaGated forwards from the top-level request and from bootOptions', async () => {
  const top = createFakeBootFactory({ frames: 5 });
  const r1 = await bootWith(top, { holdClockWhileMediaGated: true });
  assert.equal(top.calls[0].options.holdClockWhileMediaGated, true);
  assert.equal(r1.sample.bootOptions.holdClockWhileMediaGated, true);

  const nested = createFakeBootFactory({ frames: 5 });
  const r2 = await bootWith(nested, { bootOptions: { holdClockWhileMediaGated: true } });
  assert.equal(nested.calls[0].options.holdClockWhileMediaGated, true);
  assert.equal(r2.sample.bootOptions.holdClockWhileMediaGated, true);

  // Explicit nested false wins over a top-level true request.
  const off = createFakeBootFactory({ frames: 5 });
  const r3 = await bootWith(off, { holdClockWhileMediaGated: true, bootOptions: { holdClockWhileMediaGated: false } });
  assert.equal(off.calls[0].options.holdClockWhileMediaGated, false);
  assert.equal(r3.sample.bootOptions.holdClockWhileMediaGated, false);

  // Unset forwards false (the boot default), never undefined-junk.
  const bare = createFakeBootFactory({ frames: 5 });
  const r4 = await bootWith(bare);
  assert.equal(bare.calls[0].options.holdClockWhileMediaGated, false);
  assert.equal(r4.sample.bootOptions.holdClockWhileMediaGated, false);
});

test('m812 poll: parseSamplePollValue carries audioRequested/bootOptions through with junk normalised', () => {
  const good = parseSamplePollValue(JSON.stringify({
    present: true,
    ready: true,
    audioRequested: false,
    bootOptions: { holdClockWhileMediaGated: true, audio: { sampleRate: 8000 } },
  }));
  assert.equal(good.audioRequested, false);
  assert.equal(good.bootOptions.holdClockWhileMediaGated, true);
  assert.deepEqual(good.bootOptions.audio, { sampleRate: 8000 });

  const junk = parseSamplePollValue(JSON.stringify({
    present: true,
    ready: true,
    audioRequested: 'yes',
    bootOptions: { holdClockWhileMediaGated: 'yep' },
  }));
  assert.equal(junk.audioRequested, null);
  assert.deepEqual(junk.bootOptions, { holdClockWhileMediaGated: null });

  const absent = parseSamplePollValue(JSON.stringify({ present: true, ready: true }));
  assert.equal(absent.audioRequested, null);
  assert.equal(absent.bootOptions, null);

  // Round-2 (review P2-2): `bootOptions.audio` is bounded to boolean-or-plain-
  // object. String/number/array junk becomes `null` and never flows verbatim
  // into the report (the pre-fix ternary copied both branches).
  for (const junkAudio of ['yes-please', 42, [1, 2], null]) {
    const polled = parseSamplePollValue(JSON.stringify({
      present: true,
      ready: true,
      bootOptions: { holdClockWhileMediaGated: true, audio: junkAudio },
    }));
    assert.equal(polled.bootOptions.audio, null, `audio=${JSON.stringify(junkAudio)}`);
  }
  for (const goodAudio of [true, false, { sampleRate: 8000 }, {}]) {
    const polled = parseSamplePollValue(JSON.stringify({
      present: true,
      ready: true,
      bootOptions: { holdClockWhileMediaGated: true, audio: goodAudio },
    }));
    assert.deepEqual(polled.bootOptions.audio, goodAudio);
  }
});

test('m812 diagnostics: audio counters and clock-hold episode are shaped recorded-only with junk -> null', () => {
  const sample = makePassingSample();
  sample.diagnostics.audio = {
    enabled: true,
    installed: true,
    disposed: false,
    contextCount: 2,
    nodeCount: 7,
    bufferCount: 1,
    edgeCount: 3,
  };
  sample.diagnostics.imageResources = {
    state: 'pending',
    pending: 1,
    gatedFrames: 4,
    gate: {
      timeoutMs: 5000,
      holdClock: true,
      clockHeld: false,
      heldElapsedMs: 120,
      heldMs: 120,
      heldTicks: 3,
      heldMsLast: 50,
      heldMsTotal: 120,
      timedOut: 'never',
    },
  };
  sample.diagnostics.clock = { holdOffsetMs: 120, ticks: 9 };

  const shaped = shapeDiagnosticsSummary(sample);
  assert.deepEqual(shaped.audio, {
    enabled: true,
    installed: true,
    disposed: false,
    contextCount: 2,
    nodeCount: 7,
    bufferCount: 1,
    edgeCount: 3,
  });
  assert.deepEqual(shaped.clockHold, {
    holdClock: true,
    clockHeld: false,
    heldElapsedMs: 120,
    heldMs: 120,
    heldTicks: 3,
    heldMsLast: 50,
    heldMsTotal: 120,
    holdOffsetMs: 120,
  });
  // The trimmed gate block inside imageResources carries the same fields.
  assert.equal(shaped.imageResources.gate.holdClock, true);
  assert.equal(shaped.imageResources.gate.clockHeld, false);
  assert.equal(shaped.imageResources.gate.heldMs, 120);
  assert.equal(shaped.imageResources.gate.timedOut, null);

  // Junk counters never fabricate numbers.
  const junkSample = makePassingSample();
  junkSample.diagnostics.audio = { enabled: 'yes', contextCount: 'two' };
  junkSample.diagnostics.clock = { holdOffsetMs: 'later' };
  const junkShaped = shapeDiagnosticsSummary(junkSample);
  assert.deepEqual(junkShaped.audio, {
    enabled: null,
    installed: null,
    disposed: null,
    contextCount: null,
    nodeCount: null,
    bufferCount: null,
    edgeCount: null,
  });
  assert.equal(junkShaped.clockHold, null);

  // Absent sources stay null (pre-M763 / pre-shim boots), never zero-filled.
  const bare = shapeDiagnosticsSummary(makePassingSample());
  assert.equal(bare.audio, null);
  assert.equal(bare.clockHold, null);

  // Round-2 (review P2-1): real M763 boots always publish the gate and
  // `clock.holdOffsetMs` (init 0), so presence alone must not populate
  // `clockHold`. A default-off run (hold requested=false, nothing ever held)
  // reads `null` here; the raw gate fields still ride in `imageResources.gate`.
  const defaultOff = makePassingSample();
  defaultOff.diagnostics.imageResources = {
    state: 'idle',
    pending: 0,
    gatedFrames: 0,
    gate: {
      timeoutMs: 5000,
      holdClock: false,
      clockHeld: false,
      heldElapsedMs: 0,
      heldMs: 0,
      heldTicks: 0,
      heldMsLast: 0,
      heldMsTotal: 0,
      timedOut: false,
    },
  };
  defaultOff.diagnostics.clock = { holdOffsetMs: 0, ticks: 9 };
  const defaultOffShaped = shapeDiagnosticsSummary(defaultOff);
  assert.equal(defaultOffShaped.clockHold, null);
  assert.equal(defaultOffShaped.imageResources.gate.holdClock, false);
  assert.equal(defaultOffShaped.imageResources.gate.heldMs, 0);

  // Enabled-but-never-held still populates (hold was requested): a held
  // episode with zero counters is distinguishable from default-off.
  const enabledIdle = makePassingSample();
  enabledIdle.diagnostics.imageResources = {
    state: 'idle',
    pending: 0,
    gatedFrames: 0,
    gate: { holdClock: true, clockHeld: false, heldMs: 0, heldTicks: 0 },
  };
  enabledIdle.diagnostics.clock = { holdOffsetMs: 0 };
  assert.deepEqual(shapeDiagnosticsSummary(enabledIdle).clockHold, {
    holdClock: true,
    clockHeld: false,
    heldElapsedMs: null,
    heldMs: 0,
    heldTicks: 0,
    heldMsLast: null,
    heldMsTotal: null,
    holdOffsetMs: 0,
  });

  // Ever-held counters alone (flags absent) also populate.
  const everHeld = makePassingSample();
  everHeld.diagnostics.imageResources = { gate: { heldMsTotal: 42 } };
  assert.equal(shapeDiagnosticsSummary(everHeld).clockHold.heldMsTotal, 42);
});

function reportFor(sample, options = {}) {
  return buildSampleReport({
    gameId: 'brick-breaker',
    baseUrl: sample.baseUrl,
    sample,
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    consoleMessages: [],
    pageErrors: [],
  }, options);
}

test('m812 report: runnerConfig records the effective hold-clock/audio config and the page-reported flags', () => {
  const sample = makePassingSample();
  sample.audioRequested = true;
  sample.bootOptions = { holdClockWhileMediaGated: true };
  const report = reportFor(sample);
  // Round-2 (review P2-3): `runnerConfig` is the *effective* config — the
  // page-reported `bootOptions.holdClockWhileMediaGated=true` wins over the
  // empty CLI options (the pre-fix test pinned the contradictory
  // `runnerConfig=false` next to `bootOptions=true`).
  assert.equal(report.runnerConfig.holdClockWhileMediaGated, true);
  assert.equal(report.runnerConfig.audio, true);
  assert.equal(report.audioRequested, true);
  assert.deepEqual(report.bootOptions, { holdClockWhileMediaGated: true });
  assert.equal(report.pass, true);

  // A page-side opt-out the CLI never saw wins over the CLI defaults:
  // `opts.audio` unset (default true) must not contradict `audioRequested=false`.
  const pageOptOut = makePassingSample();
  pageOptOut.audioRequested = false;
  pageOptOut.bootOptions = { holdClockWhileMediaGated: false, audio: false };
  const optOutReport = reportFor(pageOptOut, {});
  assert.equal(optOutReport.runnerConfig.audio, false);
  assert.equal(optOutReport.runnerConfig.holdClockWhileMediaGated, false);
  assert.equal(optOutReport.audioRequested, false);
  assert.deepEqual(optOutReport.bootOptions, { holdClockWhileMediaGated: false, audio: false });

  // And a page-side hold opt-out wins over a CLI `--hold-clock`.
  const holdOffPage = makePassingSample();
  holdOffPage.bootOptions = { holdClockWhileMediaGated: false };
  assert.equal(
    reportFor(holdOffPage, { holdClockWhileMediaGated: true }).runnerConfig.holdClockWhileMediaGated,
    false,
  );

  // With no page-reported flags the CLI options apply as before.
  const heldReport = reportFor(makePassingSample(), { holdClockWhileMediaGated: true, audio: false });
  assert.equal(heldReport.runnerConfig.holdClockWhileMediaGated, true);
  assert.equal(heldReport.runnerConfig.audio, false);

  // Validated shim-options objects from the page survive into runnerConfig.
  const objectSample = makePassingSample();
  objectSample.bootOptions = { holdClockWhileMediaGated: false, audio: { sampleRate: 22050 } };
  assert.deepEqual(reportFor(objectSample).runnerConfig.audio, { sampleRate: 22050 });

  // Round-2 (review P2-2): junk audio values never land verbatim in the report.
  const junkPage = makePassingSample();
  junkPage.bootOptions = { holdClockWhileMediaGated: false, audio: 'nope' };
  const junkPageReport = reportFor(junkPage, {});
  assert.equal(junkPageReport.bootOptions.audio, null);
  assert.equal(junkPageReport.runnerConfig.audio, true);
  assert.equal(reportFor(makePassingSample(), { audio: 'nope' }).runnerConfig.audio, null);
  assert.equal(reportFor(makePassingSample(), { audio: 42 }).runnerConfig.audio, null);
  assert.deepEqual(reportFor(makePassingSample(), { audio: [1] }).runnerConfig.audio, null);

  // Missing page-reported flags stay null in the report (never fabricated).
  const bareReport = reportFor(makePassingSample());
  assert.equal(bareReport.audioRequested, null);
  assert.equal(bareReport.bootOptions, null);
});
