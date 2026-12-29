// M786: boxhead AIR never presents a frame (M781 HIGH) — boot half.
//
// M781 observed on latest base: renderedFrames=0, instanceCount=0,
// pending=46, svg ensure 28 entries with decodeInFlight never settling,
// CDP timeout. The registry half (test/air-svg/m786-*.test.mjs) pins the
// M742-r2 variant split (14 -> 28). This half pins the boot half:
//   (1) a boxhead-shaped page (14 inline icons under an ancestor inline
//       custom property) settles decodeInFlight to 0 and presents frames
//       instead of holding the media gate forever;
//   (2) a never-settling SVG decode is bounded by
//       options.svgOptions.decodeTimeoutMs and fails open into a real
//       counted failure (svg.failedTotal / lastError), never a silent
//       gate starvation;
//   (3) svgOptions.decodeTimeoutMs validation is fail-closed;
//   (4) syncSvgEntryTexture reaches ensureEntry for ready entries.

import test from 'node:test';
import assert from 'node:assert/strict';


import {
  createFakeEnv,
  createRecordingEvaluator,
  createStubAssemblyFactory,
} from './helpers.mjs';
import { createAirGameBoot, readCoreWasm } from './helpers.mjs';

const BASE = 'https://games.test/game/index.html';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushAsync(turns = 12) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';

function boxheadHtml(iconCount = 14) {
  return `<html><body><div id="root" style="--ui-scale: 1; --paper: #f3ead8">${ICON.repeat(iconCount)}</div><script>setup</script></body></html>`;
}

function svgBoot({ html = boxheadHtml(), bootOptions = {}, envExtra = {} } = {}) {
  const envBundle = createFakeEnv();
  const env = { ...envBundle.env, ...envExtra };
  const stub = createStubAssemblyFactory({});
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html,
      mode: 'webgl2',
      virtualTime: 0,
      evaluator: createRecordingEvaluator().evaluate,
      coreWasm: readCoreWasm(),
      ...bootOptions,
      deps: { createAssembly: stub },
    },
  });
  return { boot, stub, envBundle };
}

test('m786: boxhead-shaped 14 inline icons under an inline var ancestor settle and present', async () => {
  const gates = [];
  const { boot } = svgBoot({
    envExtra: {
      createImageBitmap() {
        const gate = deferred();
        gates.push(gate);
        return gate.promise;
      },
    },
  });
  try {
    await boot.init();
    // First tick is held by the media gate while decodes are in flight.
    assert.equal(boot.render(16).reason, 'images-pending');
    let diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.svg.entries, 14, 'one registry entry per icon (pre-fix: 28)');
    assert.equal(diag.svg.decodeInFlight, 14, 'one tracked ensure per icon');

    // Settle every decode the raster cache started (identical icons
    // share one cache entry; distinct decodes each resolve here).
    gates.forEach((gate) => gate.resolve({ image: { id: 'icon' }, width: 24, height: 24 }));
    await flushAsync();
    assert.equal(boot.render(32).rendered, true, 'frames present once media settles');
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.svg.decodeInFlight, 0);
    assert.equal(diag.svg.entries, 14);
    assert.equal(diag.pending, 0);
    assert.equal(diag.state, 'ready');
    assert.equal(boot.getDiagnostics().frames.renderedFrames, 1, 'the presented frame is counted');
  } finally {
    boot.dispose();
  }
});

test('m786: never-settling SVG decode is bounded by svgOptions.decodeTimeoutMs and fails open counted', async () => {
  const { boot } = svgBoot({
    html: boxheadHtml(2),
    bootOptions: { svgOptions: { decodeTimeoutMs: 40 } },
    envExtra: {
      createImageBitmap: () => new Promise(() => {}),
    },
  });
  try {
    await boot.init();
    assert.equal(boot.render(16).reason, 'images-pending');
    let diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.svg.decodeInFlight, 2);

    // The decode timeout (40ms real time) rejects the tracked ensures;
    // the next ticks must present instead of gating forever.
    await new Promise((resolve) => setTimeout(resolve, 90));
    await flushAsync();
    const first = boot.render(48);
    assert.equal(first.rendered, true, 'timed-out decodes fail open instead of starving frames');
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.svg.decodeInFlight, 0, 'timed-out ensures leave decodeInFlight');
    assert.ok(diag.svg.failedTotal >= 1, 'timeout counted as a real decode failure');
    assert.match(String(diag.svg.lastError || ''), /timed out/);
    assert.equal(boot.render(64).rendered, true, 'subsequent frames keep presenting');
  } finally {
    boot.dispose();
  }
});

test('m786: svgOptions.decodeTimeoutMs validation rejects bad values, null means default (disabled)', async () => {
  const envBundle = createFakeEnv();
  const stub = createStubAssemblyFactory({});
  const baseOptions = {
    html: '<html><body></body></html>',
    mode: 'webgl2',
    virtualTime: 0,
    evaluator: createRecordingEvaluator().evaluate,
    deps: { createAssembly: stub },
  };
  for (const bad of [0, -1, Number.NaN, '40', Infinity]) {
    assert.throws(() => createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      options: { ...baseOptions, svgOptions: { decodeTimeoutMs: bad } },
    }), /svgOptions\.decodeTimeoutMs/, `decodeTimeoutMs=${String(bad)}`);
  }
  for (const ok of [null, undefined, 1, 40]) {
    const boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      options: {
        ...baseOptions,
        svgOptions: ok === undefined ? {} : { decodeTimeoutMs: ok },
      },
    });
    try {
      await boot.init();
      assert.equal(boot.svgRegistry.entries.size, 0);
    } finally {
      boot.dispose();
    }
  }
});

test('m786: syncSvgEntryTexture stamps textureRef/page via ensureEntry on the live entry', async () => {
  const { boot } = svgBoot({
    html: boxheadHtml(1),
    envExtra: {
      createImageBitmap: () => Promise.resolve({ image: { id: 'icon' }, width: 24, height: 24 }),
    },
  });
  try {
    await boot.init();
    // The immediate decoder settles on microtasks, so the presenting
    // tick is the one after the gated first tick (boot decodes defer
    // until after assembly creation, then settle asynchronously).
    boot.render(16);
    await flushAsync();
    assert.equal(boot.render(32).rendered, true);
    const diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.svg.ready, 1);
    const entry = [...boot.svgRegistry.entries.values()][0];
    assert.equal(entry.status, 'ready');
    await boot.svgRegistry.ensureEntry(entry.key, { textureRef: 7, page: 7 });
    assert.equal(entry.resource.textureRef, 7);
    assert.equal(entry.resource.page, 7);
  } finally {
    boot.dispose();
  }
});
