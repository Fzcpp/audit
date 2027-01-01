// M863: the diagnostics snapshot enriched by air-web-boot must keep
// `renderedRuns` lazy: publishing a frame must not read/clone `snapshot.renderedRuns`
// (an upstream accessor would otherwise be forced, or a plain array eagerly copied),
// while external readers still get a fresh isolated copy on every read, in the
// original key order and with the unchanged timing/lastFrame enrichment.
//
// Pure Node (fake env + stub assembly), no browser.

import test from 'node:test';
import assert from 'node:assert/strict';

import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import {
  createAirGameBoot,
  createFakeEnv,
  createFakeHost,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  createStubPresenterFactory,
} from './helpers.mjs';

const HTML = '<html><body><div id="box">lazy runs</div></body></html>';
const EXPECTED_KEYS = 'engine,ready,frameCount,layoutCount,drawnBoxes,drawnTextRuns,drawnGlyphs,drawCalls,nonBlankSample,renderedRuns,lastFrame,timing,error,errorCount,errorPhase,frameInFlight';

function makeStoredRuns(text) {
  return [
    { kind: 'box', rect: [0, 0, 100, 50], instanceIndex: 0 },
    { kind: 'text', rect: [10, 20, 120.5, 24.25], text, instanceIndex: 1 },
  ];
}

function makeCountingSnapshot(text) {
  const stored = makeStoredRuns(text);
  const state = { reads: 0 };
  const snapshot = {
    engine: 'air-native',
    ready: true,
    frameCount: 3,
    layoutCount: 2,
    drawnBoxes: 1,
    drawnTextRuns: 1,
    drawnGlyphs: 4,
    drawCalls: 2,
    nonBlankSample: { alphaPixelRatio: 0.5 },
    get renderedRuns() {
      state.reads += 1;
      return stored;
    },
    lastFrame: { frameMs: 4, layoutMs: 2, buildMs: 0.5, uploadMs: 0.25, drawMs: 1, instanceCount: 3, drawCalls: 2, textureUploads: 0 },
    timing: { bootPrewarmMs: null, mountMs: 3, firstFrameMs: null },
    error: null,
    errorCount: 0,
    errorPhase: null,
    frameInFlight: false,
  };
  return { snapshot, stored, state };
}

function makePlainSnapshot(text) {
  return {
    engine: 'air-native',
    ready: true,
    frameCount: 7,
    layoutCount: 5,
    drawnBoxes: 1,
    drawnTextRuns: 1,
    drawnGlyphs: 4,
    drawCalls: 2,
    nonBlankSample: { alphaPixelRatio: 0.25 },
    renderedRuns: makeStoredRuns(text),
    lastFrame: { frameMs: 6, layoutMs: 3, buildMs: 1, uploadMs: 0.5, drawMs: 1.5, instanceCount: 3, drawCalls: 2, textureUploads: 0 },
    timing: { bootPrewarmMs: 12.5, mountMs: 3, firstFrameMs: 8 },
    error: null,
    errorCount: 0,
    errorPhase: null,
    frameInFlight: false,
  };
}

function assertLazyAccessor(out) {
  assert.equal(Object.keys(out).join(','), EXPECTED_KEYS, 'published snapshot key order preserved');
  const desc = Object.getOwnPropertyDescriptor(out, 'renderedRuns');
  assert.ok(desc, 'renderedRuns is an own property');
  assert.equal(desc.enumerable, true);
  assert.equal(desc.configurable, true);
  assert.equal(typeof desc.get, 'function');
  assert.equal('value' in desc, false, 'renderedRuns must be an accessor, not a data property');
}

function assertIsolatedReads(out, stored) {
  const first = out.renderedRuns;
  assert.deepEqual(first, stored, 'first external read returns the runs');
  const second = out.renderedRuns;
  assert.deepEqual(second, stored, 'second external read returns the runs');
  assert.notEqual(first, second, 'each external read returns a fresh array');
  assert.notEqual(first[0], second[0], 'each external read returns fresh run entries');
  assert.notEqual(first[0].rect, second[0].rect, 'each external read returns a fresh rect array');
  assert.notEqual(first, stored, 'the source array is never exposed directly');
  assert.notEqual(first[0], stored[0], 'the source run entry is never exposed directly');

  const originalText = stored[1].text;
  first[0].rect[0] = 999;
  first[1].text = 'MUTATED';
  first[1].rect.push(1);
  first.push({ kind: 'box', rect: [1, 2, 3, 4], instanceIndex: 9 });
  const third = out.renderedRuns;
  assert.deepEqual(third, stored, 'mutating a returned copy must not affect later reads');
  assert.equal(stored[0].rect[0], 0, 'source rect untouched');
  assert.equal(stored[1].text, originalText, 'source text untouched');
  assert.deepEqual(stored[0].rect, [0, 0, 100, 50], 'source rect array untouched');
}

test('enrich publish does not read renderedRuns; external reads return isolated fresh copies', async () => {
  const published = [];
  let currentSnapshot = makeCountingSnapshot('开始游戏');
  const createAssembly = createStubAssemblyFactory({
    onRenderFrame(timestamp, handle, record) {
      record.options.publishDiagnostics(currentSnapshot.snapshot);
    },
  });
  const envBundle = createFakeEnv();
  const hostBundle = createFakeHost();
  const boot = createAirGameBoot({
    env: envBundle.env,
    host: hostBundle.host,
    baseUrl: 'https://games.test/m863/index.html',
    options: {
      html: HTML,
      mode: 'webgl2',
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly, createPresenter: createStubPresenterFactory() },
      publishDiagnostics: (snap) => { published.push(snap); },
    },
  });
  try {
    await boot.init();
    boot.render(16);
    assert.equal(published.length, 1);
    assert.equal(currentSnapshot.state.reads, 0, 'frame publish must not read snapshot.renderedRuns');

    const out = published[0];
    assert.notEqual(out, currentSnapshot.snapshot);
    assertLazyAccessor(out);
    assert.equal(out.engine, 'air-native');
    assert.equal(out.frameCount, 3);
    assert.equal(out.nonBlankSample.alphaPixelRatio, 0.5);
    assert.equal(out.error, null);
    assert.equal(out.frameInFlight, false);
    assert.notEqual(out.lastFrame, currentSnapshot.snapshot.lastFrame, 'lastFrame is rebuilt');
    assert.equal(out.lastFrame.layoutMs, 2);
    assert.equal(out.lastFrame.layoutRan, true);
    assert.equal(typeof out.timing.bootTotalMs, 'number');
    assert.equal(out.timing.mountMs, 3);
    assert.equal(out.timing.bootPrewarmMs, null);
    assert.equal(currentSnapshot.state.reads, 0, 'enrichment itself reads renderedRuns zero times');

    assertIsolatedReads(out, currentSnapshot.stored);
    const readsAfterIsolation = currentSnapshot.state.reads;
    assert.equal(readsAfterIsolation, 3, 'one source read per external renderedRuns read (plus validate below)');
    assert.deepEqual(validateDiagnosticsSnapshot(out), { ok: true, errors: [] });
    assert.equal(currentSnapshot.state.reads, readsAfterIsolation + 1, 'validator read triggers one more lazy read');

    // Second publish: plain array snapshot (no accessor upstream). Its runs must
    // also stay uncopied during publish and isolated on external reads.
    const plain = makePlainSnapshot('Best');
    currentSnapshot = { snapshot: plain, stored: plain.renderedRuns, state: { reads: 0 } };
    boot.render(32);
    assert.equal(published.length, 2);
    const out2 = published[1];
    assert.notEqual(out2, plain);
    assertLazyAccessor(out2);
    assert.equal(out2.frameCount, 7);
    assert.equal(out2.timing.bootPrewarmMs, 12.5);
    assert.equal(out2.lastFrame.layoutMs, 3);
    assert.equal(out2.lastFrame.layoutRan, true);
    assert.notEqual(out2.renderedRuns, plain.renderedRuns, 'plain array never exposed directly');
    assertIsolatedReads(out2, plain.renderedRuns);
    assert.equal(plain.renderedRuns[0].rect[0], 0);
    assert.deepEqual(validateDiagnosticsSnapshot(out2), { ok: true, errors: [] });

    // The previously published snapshot keeps reading from its own source.
    assert.deepEqual(out.renderedRuns, makeStoredRuns('开始游戏'));
  } finally {
    boot.dispose();
  }
});

test('host publish route keeps window.__audit-style snapshot lazy and ordered', async () => {
  const current = makeCountingSnapshot('HUD');
  const createAssembly = createStubAssemblyFactory({
    onRenderFrame(timestamp, handle, record) {
      record.options.publishDiagnostics(current.snapshot);
    },
  });
  const envBundle = createFakeEnv();
  const hostBundle = createFakeHost();
  const boot = createAirGameBoot({
    env: envBundle.env,
    host: hostBundle.host,
    baseUrl: 'https://games.test/m863-host/index.html',
    options: {
      html: HTML,
      mode: 'webgl2',
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly, createPresenter: createStubPresenterFactory() },
    },
  });
  try {
    await boot.init();
    boot.render(16);
    assert.equal(hostBundle.state.published.length, 1);
    const published = hostBundle.state.published[0];
    assert.equal(current.state.reads, 0, 'host publish path must not read renderedRuns during the frame');
    assertLazyAccessor(published);
    assert.equal(hostBundle.host.readDiagnostics(), published);
    assertIsolatedReads(published, current.stored);
  } finally {
    boot.dispose();
  }
});
