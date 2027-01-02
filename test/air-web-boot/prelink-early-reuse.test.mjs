// M888: BOOTPRELINKREUSE — the t≈0 early parallel compile+link handle retains its
// linked program and is reused at assembly time (never cancelled + relinked), so
// renderer gets that exact WebGLProgram via takeProgram() + prelinkedOwnership.
// Fallback fresh link runs only when no early handle exists; caller shader
// options always win and untransferred retained programs are deleted once.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createFakeEnv,
  createMockGL2,
  createAirGameBoot,
  createFetchTable,
} from './helpers.mjs';

const BASE = 'https://games.test/prelink-reuse/index.html';
const HTML = '<html><body><div style="width:40px;height:20px;background:#00aa55"></div></body></html>';
const COMPLETION_STATUS_KHR = 0x91b1;

function instrumentGl(gl, opts = {}) {
  const programs = [];
  const deletedPrograms = [];
  const linkEvents = [];
  const compiledSources = [];
  let linkCount = 0;
  const failLinks = opts.failLinks === undefined ? 0 : opts.failLinks;
  const throwOnLinkNumber = opts.throwOnLinkNumber || 0;

  const origCreateProgram = gl.createProgram;
  const origLinkProgram = gl.linkProgram;
  const origCompileShader = gl.compileShader;
  const origDeleteProgram = gl.deleteProgram;

  gl.getExtension = (name) => (name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null);

  gl.createProgram = (...a) => {
    const p = origCreateProgram(...a);
    p.__createdIndex = programs.length;
    programs.push(p);
    return p;
  };
  gl.compileShader = (shader, ...a) => {
    compiledSources.push(shader.source);
    return origCompileShader(shader, ...a);
  };
  gl.linkProgram = (p) => {
    linkCount += 1;
    linkEvents.push({ program: p, linkCount });
    if (throwOnLinkNumber > 0 && linkCount === throwOnLinkNumber) {
      throw new Error('injected linkProgram throw');
    }
    if (linkCount <= failLinks) {
      p.linked = false;
      return undefined;
    }
    return origLinkProgram(p);
  };
  gl.getProgramParameter = (p, pname) => {
    if (pname === COMPLETION_STATUS_KHR) {
      return typeof opts.getCompletion === 'function' ? opts.getCompletion(p) : true;
    }
    if (pname === gl.LINK_STATUS) return p.linked !== false;
    return true;
  };
  gl.deleteProgram = (p) => {
    if (p) deletedPrograms.push(p);
    return origDeleteProgram(p);
  };

  return {
    programs,
    deletedPrograms,
    linkEvents,
    compiledSources,
    get linkCount() { return linkCount; },
    simulateThirdPartyLink() {
      const p = origCreateProgram();
      p.__thirdParty = true;
      origLinkProgram(p);
      return p;
    },
  };
}

function bootReal(gl, extraOptions = {}, depsExtra = {}) {
  const envBundle = createFakeEnv({ gl });
  const fetchTable = createFetchTable({ [BASE]: HTML });
  return createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
    options: {
      deps: { getSharedWebGL2: () => gl, ...depsExtra },
      ...extraOptions,
    },
  });
}

test('prelink early reuse: single program linked at t≈0 before core wasm fetch is reused at assembly despite intervening links', async () => {
  const gl = createMockGL2({});
  const rec = instrumentGl(gl);
  const thirdPartyPrograms = [];
  let warmupProgramsBeforeHtmlFetch = null;
  const baseFetchTable = createFetchTable({ [BASE]: HTML });
  const envBundle = createFakeEnv({ gl });
  // HTML fetch runs immediately after the early warmup position in runInit and
  // well before core wasm / scripts / assembly — ideal point to prove t≈0 posting.
  const fetchText = async (url, ...rest) => {
    if (warmupProgramsBeforeHtmlFetch === null) {
      warmupProgramsBeforeHtmlFetch = rec.programs.length;
      // Simulate game/Three linking competing programs after t≈0 and before assembly.
      for (let i = 0; i < 3; i += 1) {
        thirdPartyPrograms.push(rec.simulateThirdPartyLink());
      }
      // Give parallel-link poll timer a turn to complete the early link before assembly.
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return baseFetchTable.fetchText(url, ...rest);
  };
  const fetchBytes = async (url, ...rest) => baseFetchTable.fetchBytes(url, ...rest);

  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText,
    fetchBytes,
    fetchBytes,
    options: {
      rendererOptions: { initialCapacity: 384 },
      deps: { getSharedWebGL2: () => gl },
    },
  });
  try {
    await boot.init();
    const renderer = boot.runtimeHandle.renderer;
    assert.equal(warmupProgramsBeforeHtmlFetch, 1, 'early link program was posted at t≈0 before HTML/core/scripts load');
    assert.equal(thirdPartyPrograms.length, 3, 'simulated third-party links occurred after early link');
    assert.equal(rec.programs.length, 1, 'no second parallel link at assembly time');
    assert.equal(rec.linkCount, 1, 'linkProgram called only once: renderer did zero sync compile/link');
    assert.equal(renderer.program, rec.programs[0], 'renderer gets the exact program linked at t≈0');
    assert.ok(!thirdPartyPrograms.includes(renderer.program), 'renderer program is distinct from all third-party programs');
    assert.equal(renderer._builtinShaderClipActive, true);
    assert.equal(renderer._ownsProgram, true);
    assert.equal(renderer._gpuCapacityInstances, 384, 'other rendererOptions fields preserved alongside prelinked program');
    assert.equal(rec.compiledSources.length, 2, 'only early compile of vs+fs ran; renderer did zero shader compilation');
    assert.equal(rec.deletedPrograms.length, 0, 'transferred early program is never deleted before dispose');
  } finally {
    boot.dispose();
  }
  assert.equal(rec.deletedPrograms.filter((p) => p === rec.programs[0]).length, 1, 'dispose deletes prelinked program exactly once');
  assert.equal(rec.deletedPrograms.length, 1);
});

test('prelink non-blocking: init and render skip overlay while link pending without cancel/relink and materialize the same program once ready', async () => {
  const gl = createMockGL2({});
  let completionReady = false;
  const rec = instrumentGl(gl, { getCompletion: () => completionReady });
  const origGetUniformLocation = gl.getUniformLocation.bind(gl);
  gl.getUniformLocation = (p, name) => {
    if (!completionReady && p === rec.programs[0]) throw new Error('SYNC_BLOCK_ON_LINKING_PROGRAM');
    return origGetUniformLocation(p, name);
  };
  const origUseProgram = gl.useProgram.bind(gl);
  gl.useProgram = (p) => {
    if (!completionReady && p && p === rec.programs[0]) throw new Error('SYNC_BLOCK_ON_LINKING_PROGRAM');
    return origUseProgram(p);
  };
  const origDrawArraysInstanced = gl.drawArraysInstanced.bind(gl);
  gl.drawArraysInstanced = (mode, first, count, instanceCount) => {
    if (!completionReady && gl.state.currentProgram === rec.programs[0]) throw new Error('SYNC_BLOCK_ON_LINKING_PROGRAM');
    return origDrawArraysInstanced(mode, first, count, instanceCount);
  };
  const boot = bootReal(gl);
  const initPromise = boot.init();
  let settledEarly = false;
  initPromise.then(() => { settledEarly = true; }, () => { settledEarly = true; });
  try {
    await initPromise;
    assert.equal(settledEarly, true, 'boot.init() resolves without waiting for slow early parallel link');
    assert.equal(completionReady, false, 'link was still pending when init settled');
    assert.equal(rec.programs.length, 1, 'only the early program exists after non-blocking init');
    assert.equal(rec.linkCount, 1, 'no relink submitted while link is pending');
    assert.equal(rec.deletedPrograms.length, 0, 'early handle was not cancelled while pending');

    const renderer = boot.runtimeHandle.renderer;
    assert.equal(renderer.program, null, 'program not materialized yet while link is still pending');
    assert.equal(rec.programs.length, 1, 'renderer constructor did not compile a second program');

    let gameTicks = 0;
    boot.frameQueue.add(() => { gameTicks += 1; });
    const pendingFrame = boot.render(16);
    assert.equal(pendingFrame.rendered, false, 'pending overlay render reports rendered:false');
    assert.equal(boot.lastFrame.rendered, false);
    assert.equal(gameTicks, 1, 'game rAF callback drained during pending render');
    assert.equal(renderer.program, null, 'renderer skipped AIR overlay while link pending');
    assert.equal(rec.programs.length, 1, 'still no second program compiled during pending render');

    completionReady = true;
    await new Promise((resolve) => setTimeout(resolve, 60));
    const readyFrame = boot.render(32);
    assert.equal(readyFrame.rendered, true, 'overlay rendered once link is complete');

    assert.equal(rec.programs.length, 1, 'after completion renderer used the single early program');
    assert.equal(rec.linkCount, 1, 'linkProgram ran only once for the whole boot');
    assert.equal(renderer.program, rec.programs[0], 'renderer materialized the exact early-linked program on first ready draw');
    assert.deepEqual(Object.keys(renderer._uniforms).sort(), ['clipScroll', 'clipTable', 'dpr', 'gradTable', 'texture', 'viewport']);
    assert.equal(rec.compiledSources.length, 2, 'no extra shader compilation after early link finished');
    assert.equal(rec.deletedPrograms.length, 0, 'program not deleted before dispose');
  } finally {
    boot.dispose();
  }
  assert.equal(rec.deletedPrograms.filter((p) => p === rec.programs[0]).length, 1);
  assert.equal(rec.deletedPrograms.length, 1);
});

test('prelink early reuse: fresh fallback link starts at assembly only when early handle is null (early warm GL threw)', async () => {
  const gl = createMockGL2({});
  const rec = instrumentGl(gl);
  const linkWarmGlCalls = [];
  const origInstrumentedLink = gl.linkProgram;
  let warmGlCalls = 0;
  gl.linkProgram = (p) => {
    linkWarmGlCalls.push(warmGlCalls);
    return origInstrumentedLink(p);
  };

  const boot = bootReal(gl, {}, {
    getSharedWebGL2: () => {
      warmGlCalls += 1;
      if (warmGlCalls === 1) throw new Error('transient early WebGL2 acquisition failure');
      return gl;
    },
  });
  try {
    await boot.init();
    const renderer = boot.runtimeHandle.renderer;
    assert.ok(warmGlCalls >= 2, `early GL attempt plus fallback GL acquisition happened (calls=${warmGlCalls})`);
    assert.deepEqual(linkWarmGlCalls, [2], 'fallback parallel link posted exactly once after warmGl became available');
    assert.equal(rec.programs.length, 1, 'exactly one program created by the fallback parallel link');
    assert.equal(rec.linkCount, 1, 'renderer performed zero sync link');
    assert.equal(renderer.program, rec.programs[0], 'renderer receives the fallback prelinked program');
    assert.equal(renderer._ownsProgram, true);
    assert.equal(rec.deletedPrograms.length, 0);
  } finally {
    boot.dispose();
  }
  assert.equal(rec.deletedPrograms.filter((p) => p === rec.programs[0]).length, 1);
});

test('prelink early reuse: early link finishes then boot fails before assembly — cleanupResources deletes retained early program exactly once', async () => {
  const gl = createMockGL2({});
  const rec = instrumentGl(gl);
  const envBundle = createFakeEnv({ gl });
  const slowFailingFetchText = async () => {
    // Leave enough wall time (> default 25ms poll interval) for the early link to complete and retain its program.
    await new Promise((resolve) => setTimeout(resolve, 90));
    throw new Error('injected HTML fetch failure after early link completed');
  };
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: slowFailingFetchText,
    fetchBytes: async () => new Uint8Array(8),
    options: { deps: { getSharedWebGL2: () => gl } },
  });

  await assert.rejects(boot.init(), /injected HTML fetch failure/);
  assert.equal(rec.programs.length, 1, 'only the early retained program was created');
  assert.equal(rec.deletedPrograms.length, 1, 'retained early program deleted by cleanupResources cancel()');
  assert.equal(rec.deletedPrograms[0], rec.programs[0]);

  boot.dispose();
  boot.dispose();
  assert.equal(rec.deletedPrograms.filter((p) => p === rec.programs[0]).length, 1, 'later dispose never double deletes');
});

test('prelink early reuse: caller program/vertexShader/fragmentShader combinations never overridden and early program deleted exactly once', async () => {
  const customVS = '#version 300 es\n// REUSE_CUSTOM_VS\nvoid main(){gl_Position=vec4(0.0);}';
  const customFS = '#version 300 es\n// REUSE_CUSTOM_FS\nvoid main(){gl_FragColor=vec4(1.0);}';

  const cases = [
    { label: 'program only', extra: (gl) => ({ program: gl.createProgram() }), expectRendererPrograms: 0, expectVS: false, expectFS: false },
    { label: 'vertexShader only', extra: () => ({ vertexShader: customVS }), expectRendererPrograms: 1, expectVS: true, expectFS: false },
    { label: 'fragmentShader only', extra: () => ({ fragmentShader: customFS }), expectRendererPrograms: 1, expectVS: false, expectFS: true },
    {
      label: 'program + vertexShader + fragmentShader',
      extra: (gl) => ({ program: gl.createProgram(), vertexShader: customVS, fragmentShader: customFS }),
      expectRendererPrograms: 0,
      expectVS: false,
      expectFS: false,
    },
  ];

  for (const c of cases) {
    const gl = createMockGL2({});
    // Create caller program before instrumenting so it is tracked distinctly from parallel-link programs.
    const callerExtras = c.extra(gl);
    const callerProgram = callerExtras.program || null;
    const rec = instrumentGl(gl);

    const boot = bootReal(gl, { rendererOptions: callerExtras });
    let earlyProgram = null;
    try {
      await boot.init();
      const renderer = boot.runtimeHandle.renderer;
      earlyProgram = rec.programs[0];
      assert.ok(earlyProgram, `${c.label}: early prelinked program was created`);
      // linkCount === 1 means parallel link ran once; +1 only when renderer had to compile synchronously.
      assert.equal(rec.linkCount, 1 + c.expectRendererPrograms, `${c.label}: no parallel-link relink; linkProgram only early + optional renderer sync`);
      if (callerProgram) {
        assert.equal(renderer.program, callerProgram, `${c.label}: caller program wins`);
        assert.equal(renderer._ownsProgram, false, `${c.label}: caller program remains caller-owned`);
      } else {
        assert.notEqual(renderer.program, earlyProgram, `${c.label}: renderer compiled its own program, not early prelinked one`);
        assert.equal(rec.programs.length, 2, `${c.label}: early program + renderer sync program only`);
      }
      assert.equal(rec.programs.length, 1 + c.expectRendererPrograms, `${c.label}: total program creation count`);
      assert.equal(rec.compiledSources.includes(customVS), c.expectVS, `${c.label}: custom VS compiled iff caller supplied it without program`);
      assert.equal(rec.compiledSources.includes(customFS), c.expectFS, `${c.label}: custom FS compiled iff caller supplied it without program`);
      assert.equal(rec.deletedPrograms.filter((p) => p === earlyProgram).length, 1, `${c.label}: untransferred early program deleted exactly once before dispose`);
      assert.equal(rec.deletedPrograms.includes(callerProgram), false, `${c.label}: caller program never deleted`);
    } finally {
      boot.dispose();
    }
    assert.equal(rec.deletedPrograms.filter((p) => p === earlyProgram).length, 1, `${c.label}: dispose still does not double delete early program`);
    if (callerProgram) {
      assert.equal(rec.deletedPrograms.includes(callerProgram), false, `${c.label}: dispose never deletes caller program`);
    }
  }
});

test('prelink early reuse: throwing early linkProgram fails open to sync compile once without assembly relink or double delete', async () => {
  const gl = createMockGL2({});
  const rec = instrumentGl(gl, { throwOnLinkNumber: 1 });
  const boot = bootReal(gl);
  try {
    await boot.init();
    const renderer = boot.runtimeHandle.renderer;
    assert.equal(rec.programs.length, 2, 'one failed early program plus the renderer synchronous program (no fallback parallel link)');
    assert.equal(rec.linkCount, 2, 'linkProgram called once by failed early handle and once by renderer sync compile');
    assert.equal(rec.linkEvents[1].program, renderer.program, 'second linkProgram was the renderer sync compile');
    assert.equal(renderer.program, rec.programs[1], 'renderer uses its synchronously compiled program');
    assert.equal(renderer._ownsProgram, true);
    assert.equal(rec.deletedPrograms.filter((p) => p === rec.programs[0]).length, 1, 'failed early program deleted exactly once by parallel-link');
  } finally {
    boot.dispose();
  }
  assert.equal(rec.deletedPrograms.filter((p) => p === rec.programs[0]).length, 1, 'no double delete of failed early program on dispose');
  assert.equal(rec.deletedPrograms.filter((p) => p === rec.programs[1]).length, 1, 'renderer program deleted once on dispose');
});
