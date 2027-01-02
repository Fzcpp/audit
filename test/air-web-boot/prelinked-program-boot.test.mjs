// M841/M888: real-assembly boot hands the prelinked main shader program to the
// renderer through rendererOptions (prelinkedBuiltinProgram) so the renderer
// constructor performs zero shader compile/link calls; mock/custom assembly
// options stay untouched. M1142 (ADR-037): disableShaderWarmup is retired and
// warmup failures fail closed with typed errors instead of sync fallback.
// M888: the single program posted at t~0 is retained and reused at assembly
// time (no cancel of the early handle and no second parallel link).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createFakeEnv,
  createMockGL2,
  createAirGameBoot,
  createFetchTable,
  createStubAssemblyFactory,
  readCoreWasm,
} from './helpers.mjs';
import { createAirGameBoot as createRawAirGameBoot } from '../../src/air-web-boot/boot.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';

const BASE = 'https://games.test/prelinked/index.html';
const HTML = '<html><body><div style="width:40px;height:20px;background:#ff0000"></div></body></html>';
const BAKED = bakeCssTextsToPrecompiledTable([]);
const RULE_OPTS = { precompiledRules: BAKED.bytes, keyframes: BAKED.keyframes };

function instrumentGl(gl, opts = {}) {
  const programs = [];
  const shaders = [];
  const deletedPrograms = [];
  const deletedShaders = [];
  const events = [];
  const origCreateProgram = gl.createProgram;
  const origCreateShader = gl.createShader;
  const origCompileShader = gl.compileShader;
  const origLinkProgram = gl.linkProgram;
  const origDeleteProgram = gl.deleteProgram;
  const origDeleteShader = gl.deleteShader;
  let linkCount = 0;
  const failLinks = opts.failLinks === undefined ? 0 : opts.failLinks;
  gl.createProgram = (...a) => {
    const p = origCreateProgram(...a);
    p.__createdIndex = programs.length;
    programs.push(p);
    events.push('createProgram');
    return p;
  };
  gl.createShader = (...a) => {
    const s = origCreateShader(...a);
    s.__createdIndex = shaders.length;
    shaders.push(s);
    events.push('createShader');
    return s;
  };
  gl.compileShader = (...a) => {
    events.push('compileShader');
    return origCompileShader(...a);
  };
  gl.linkProgram = (p) => {
    linkCount += 1;
    events.push(`linkProgram:${p.__createdIndex}`);
    if (linkCount <= failLinks) {
      p.linked = false;
      return;
    }
    return origLinkProgram(p);
  };
  gl.deleteProgram = (p) => {
    if (p) deletedPrograms.push(p);
    events.push(`deleteProgram:${p ? p.__createdIndex : 'null'}`);
    return origDeleteProgram(p);
  };
  gl.deleteShader = (s) => {
    if (s) deletedShaders.push(s);
    return origDeleteShader(s);
  };
  return { programs, shaders, deletedPrograms, deletedShaders, events };
}

function bootReal(gl, extraOptions = {}) {
  const envBundle = createFakeEnv({ gl });
  const fetchTable = createFetchTable({ [BASE]: HTML });
  return createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
    options: {
      coreWasm: readCoreWasm(),
      deps: { getSharedWebGL2: () => gl },
      ...extraOptions,
    },
  });
}

test('prelinked boot: real assembly hands the prelinked program to the renderer with zero renderer-side compile', async () => {
  const gl = createMockGL2({});
  const rec = instrumentGl(gl);
  const boot = bootReal(gl);
  try {
    await boot.init();
    const handle = boot.runtimeHandle;
    assert.ok(handle && handle.renderer, 'real assembly exposes renderer');
    const renderer = handle.renderer;
    assert.equal(rec.programs.length, 1, 'single early compile+link program; no second parallel link at assembly time');
    const prelinked = rec.programs[0];
    assert.equal(renderer.program, prelinked, 'renderer uses the exact early-prelinked program');
    assert.equal(renderer._builtinShaderClipActive, true, 'builtin shader clip stays active for the prelinked builtin program');
    assert.equal(renderer._ownsProgram, true, 'renderer owns and will dispose the prelinked program');
    assert.equal(rec.events.filter((e) => e === 'compileShader').length, 2, 'compileShader called only by the single early parallel link (2 shaders)');
    assert.equal(rec.events.filter((e) => e === 'createProgram').length, 1, 'no second program from renderer construction or relink');
    assert.equal(rec.events.filter((e) => e.startsWith('linkProgram:')).length, 1, 'linkProgram called exactly once');
    const uniformCalls = gl.callsOf('getUniformLocation');
    assert.equal(uniformCalls[0][0], prelinked, 'renderer resolves uniforms against the prelinked program');
    assert.equal(rec.deletedPrograms.length, 0, 'no program deleted before dispose: early program transferred via takeProgram');
    assert.equal(rec.deletedShaders.length, 2, 'both temporary shaders released');

    const frame = boot.render(16);
    assert.equal(frame.rendered, true, 'frame renders through the prelinked program');
    assert.ok(gl.state.draws.length >= 1, 'draws submitted');
    assert.equal(gl.state.programsUsed.includes(prelinked), true, 'renderer bound the prelinked program for drawing');
    assert.ok(gl.state.programsUsed.every((p) => p === null || p === prelinked), 'renderer only ever bound the single early-prelinked program (or null)');
  } finally {
    boot.dispose();
  }
  assert.equal(rec.deletedPrograms.length, 1, 'dispose deletes the prelinked program exactly once');
  assert.equal(rec.deletedPrograms[0], rec.programs[0]);
  assert.equal(rec.deletedPrograms.filter((p) => p === rec.programs[0]).length, 1, 'no double delete');
});

test('prelinked boot: retired disableShaderWarmup option fails closed INVALID_OPTIONS at factory time with zero GL work', () => {
  const gl = createMockGL2({});
  const rec = instrumentGl(gl);
  assert.throws(() => bootReal(gl, { disableShaderWarmup: true }), (err) => {
    assert.equal(err.name, 'AirWebBootError');
    assert.equal(err.code, 'AIR_WEB_BOOT_INVALID_OPTIONS');
    assert.match(err.message, /disableShaderWarmup/);
    return true;
  });
  assert.equal(rec.programs.length, 0, 'no program created when disableShaderWarmup is rejected');
  assert.equal(rec.events.filter((e) => e === 'compileShader').length, 0, 'zero shader compiles');
  assert.equal(rec.deletedPrograms.length, 0);
});

test('prelinked boot: caller-supplied rendererOptions.program is respected and warmup program is cleaned up', async () => {
  const gl = createMockGL2({});
  const customProgram = gl.createProgram();
  customProgram.__createdIndex = -1;
  const rec = instrumentGl(gl);
  const boot = bootReal(gl, { rendererOptions: { program: customProgram } });
  try {
    await boot.init();
    const renderer = boot.runtimeHandle.renderer;
    assert.equal(renderer.program, customProgram, 'explicit caller program wins');
    assert.equal(renderer._ownsProgram, false, 'caller program stays caller-owned');
    assert.equal(renderer._builtinShaderClipActive, false, 'caller program is not the builtin shader');
    assert.equal(rec.programs.length, 1, 'early prelinked program still created');
    assert.equal(rec.deletedPrograms.length, 1, 'unclaimed early retained program deleted exactly once');
    assert.equal(rec.deletedPrograms[0], rec.programs[0]);
    assert.equal(rec.deletedPrograms.includes(customProgram), false, 'caller program never deleted');
  } finally {
    boot.dispose();
  }
  assert.equal(rec.deletedPrograms.includes(customProgram), false);
});

test('prelinked boot: warmup link failure fails closed with typed error and exact single deletion (no sync fallback)', async () => {
  const gl = createMockGL2({});
  const rec = instrumentGl(gl, { failLinks: 1 });
  const boot = bootReal(gl);
  await assert.rejects(boot.init(), (err) => {
    assert.equal(err.name, 'AirWebBootError');
    assert.equal(err.code, 'AIR_WEB_BOOT_ASSEMBLY_FAILED');
    return true;
  });
  assert.equal(rec.programs.length, 1, 'only the failed early program exists — zero renderer sync fallback program');
  assert.equal(rec.events.filter((e) => e.startsWith('linkProgram:')).length, 1, 'linkProgram ran exactly once');
  assert.equal(rec.events.filter((e) => e === 'compileShader').length, 2, 'only early vs+fs compiled');
  assert.deepEqual(rec.deletedPrograms, [rec.programs[0]], 'failed early program deleted once on link failure');
  boot.dispose();
  boot.dispose();
  assert.equal(rec.deletedPrograms.length, 1, 'dispose after failed init never double deletes');
});

test('prelinked boot: slow warmup link failing after deferred handoff fails closed in renderer/boot with zero second compile (M1151 ADR-037)', async () => {
  const COMPLETION_STATUS_KHR = 0x91b1;
  const gl = createMockGL2({});
  let completion = false;
  const rec = instrumentGl(gl, { failLinks: 1 });
  gl.getExtension = (name) => (name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null);
  gl.getProgramParameter = (p, pname) => {
    if (pname === COMPLETION_STATUS_KHR) return completion;
    if (pname === gl.LINK_STATUS) return p.linked !== false;
    return true;
  };
  const boot = bootReal(gl, { throwOnFrameError: true });
  try {
    await boot.init();
    assert.equal(rec.programs.length, 1, 'deferred handoff after 45ms budget created no second program');
    const renderer = boot.runtimeHandle.renderer;
    assert.equal(renderer.program, null, 'renderer deferred pending slow link');
    assert.equal(rec.events.filter((e) => e === 'compileShader').length, 2);

    completion = true;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(rec.deletedPrograms.length, 1, 'failed early link cleaned its program once');

    assert.throws(() => boot.render(32), (err) => {
      assert.equal(err.name, 'AirWebBootError');
      assert.equal(err.code, 'PROGRAM_LINK_FAILED');
      return true;
    });
    assert.equal(boot.lastFrame.rendered, false);
    assert.equal(boot.lastFrame.code, 'PROGRAM_LINK_FAILED');
    assert.equal(rec.programs.length, 1, 'zero renderer fallback compile after slow-link failure');
    assert.equal(rec.events.filter((e) => e === 'compileShader').length, 2, 'compileShader count unchanged from initial prelink');
    assert.equal(rec.events.filter((e) => e.startsWith('linkProgram:')).length, 1, 'linkProgram count unchanged from initial prelink');
  } finally {
    completion = true;
    boot.dispose();
    boot.dispose();
  }
  assert.equal(rec.deletedPrograms.filter((p) => p === rec.programs[0]).length, 1, 'failed program never double deleted across dispose');
});

test('prelinked boot: renderer constructor failure (gl:null) cleans up prelinked program exactly once', async () => {
  const gl = createMockGL2({});
  const rec = instrumentGl(gl);
  // A null gl inside rendererOptions overrides the assembly's own gl and makes
  // createWebGL2Renderer fail before the renderer exists; the ownership token
  // stays unclaimed so boot's catch deletes the prelinked program exactly once.
  const boot = bootReal(gl, { rendererOptions: { gl: null } });
  await assert.rejects(boot.init());
  assert.equal(rec.programs.length, 1, 'single early compile+link program ran before assembly creation');
  assert.equal(rec.deletedPrograms.length, 1, 'unclaimed prelinked program cleaned exactly once');
  assert.deepEqual(rec.deletedPrograms, [rec.programs[0]]);
  boot.dispose();
  assert.equal(rec.deletedPrograms.length, 1, 'later dispose does not double delete');
});

test('prelinked boot: assembly failure after renderer construction deletes prelinked program exactly once', async () => {
  const gl = createMockGL2({});
  const rec = instrumentGl(gl);
  // renderPlanKernel + renderPlanCore conflict makes createAirRuntime fail
  // AFTER the renderer was constructed (assembly rolls back via
  // renderer.dispose()). The renderer claimed ownership, so boot must not
  // delete the program a second time.
  const boot = bootReal(gl, {
    renderPlanKernel: { dummy: 1 },
    renderPlanCore: { dummy: 2 },
  });
  await assert.rejects(boot.init());
  assert.equal(rec.programs.length, 1, 'only the single early compile+link program exists');
  assert.equal(rec.deletedPrograms.filter((p) => p === rec.programs[0]).length, 1, 'prelinked program deleted exactly once');
  assert.equal(rec.deletedPrograms.length, 1, 'no double delete after renderer rollback');
  boot.dispose();
  assert.equal(rec.deletedPrograms.length, 1, 'later dispose does not double delete');
});

test('prelinked boot: dispose racing createAssembly (assembly finishes after dispose) deletes prelinked program exactly once', async () => {
  const gl = createMockGL2({});
  const rec = instrumentGl(gl);
  const origGetUniformLocation = gl.getUniformLocation;
  let sawPrelinkedUniformLookup = false;
  let triggerDispose = null;
  gl.getUniformLocation = (program, name) => {
    // Once createAir1RuntimeAssembly has constructed the renderer on the
    // prelinked program (prelinkedProgramForAssembly still set because
    // createAssemblyFn has not resolved), schedule boot.dispose() on the next
    // microtask, BEFORE createAir1RuntimeAssembly resolves its handle.
    if (!sawPrelinkedUniformLookup && program === rec.programs[0]) {
      sawPrelinkedUniformLookup = true;
      Promise.resolve().then(() => { if (triggerDispose) triggerDispose(); });
    }
    return origGetUniformLocation(program, name);
  };
  const boot = bootReal(gl);
  triggerDispose = () => boot.dispose();
  const initPromise = boot.init();
  await initPromise.catch(() => {});
  assert.equal(sawPrelinkedUniformLookup, true, 'renderer constructor ran and queried uniforms on the prelinked program');
  assert.equal(rec.programs.length, 1, 'single early compile+link program across dispose race');
  assert.equal(rec.deletedPrograms.filter((p) => p === rec.programs[0]).length, 1, 'prelinked program deleted exactly once across dispose race');
});

test('prelinked boot: caller rendererOptions.vertexShader is never overridden by the prelinked program', async () => {
  const gl = createMockGL2({});
  const rec = instrumentGl(gl);
  const compiledSources = [];
  const origCompile = gl.compileShader;
  gl.compileShader = (s) => {
    compiledSources.push(s.source);
    return origCompile(s);
  };
  const customVS = '#version 300 es\n// CUSTOM_VS_MARKER\nvoid main(){}';
  const boot = bootReal(gl, { rendererOptions: { vertexShader: customVS } });
  try {
    await boot.init();
    const renderer = boot.runtimeHandle.renderer;
    assert.equal(compiledSources.includes(customVS), true, 'caller custom vertex shader source compiled');
    assert.equal(rec.programs.length, 2, 'early prelinked program + renderer sync-compiled program');
    const prelinked = rec.programs[0];
    assert.equal(renderer.program, rec.programs[1], 'renderer uses its own compiled program, not the prelinked one');
    assert.notEqual(renderer.program, prelinked);
    assert.equal(renderer._ownsProgram, true, 'renderer owns its sync-compiled program');
    assert.equal(renderer._builtinShaderClipActive, false, 'custom vertex shader keeps legacy non-builtin clip path');
    assert.equal(rec.deletedPrograms.filter((p) => p === prelinked).length, 1, 'unclaimed prelinked program cleaned exactly once');
  } finally {
    boot.dispose();
  }
  assert.equal(rec.deletedPrograms.filter((p) => p === rec.programs[0]).length, 1, 'no later double delete of the unused prelinked program');
  assert.equal(rec.deletedPrograms.filter((p) => p === rec.programs[1]).length, 1, 'renderer program deleted once on dispose');
});

test('prelinked boot: caller rendererOptions.fragmentShader is never overridden by the prelinked program', async () => {
  const gl = createMockGL2({});
  const rec = instrumentGl(gl);
  const compiledSources = [];
  const origCompile = gl.compileShader;
  gl.compileShader = (s) => {
    compiledSources.push(s.source);
    return origCompile(s);
  };
  const customFS = '#version 300 es\n// CUSTOM_FS_MARKER\nvoid main(){}';
  const boot = bootReal(gl, { rendererOptions: { fragmentShader: customFS } });
  try {
    await boot.init();
    const renderer = boot.runtimeHandle.renderer;
    assert.equal(compiledSources.includes(customFS), true, 'caller custom fragment shader source compiled');
    assert.equal(rec.programs.length, 2, 'early prelinked program + renderer sync-compiled program');
    const prelinked = rec.programs[0];
    assert.equal(renderer.program, rec.programs[1], 'renderer uses its own compiled program, not the prelinked one');
    assert.notEqual(renderer.program, prelinked);
    assert.equal(renderer._ownsProgram, true);
    assert.equal(renderer._builtinShaderClipActive, false, 'custom fragment shader keeps legacy non-builtin clip path');
    assert.equal(rec.deletedPrograms.filter((p) => p === prelinked).length, 1, 'unclaimed prelinked program cleaned exactly once');
  } finally {
    boot.dispose();
  }
  assert.equal(rec.deletedPrograms.filter((p) => p === rec.programs[0]).length, 1, 'no later double delete of the unused prelinked program');
  assert.equal(rec.deletedPrograms.filter((p) => p === rec.programs[1]).length, 1, 'renderer program deleted once on dispose');
});

test('prelinked boot: custom deps.createAssembly receives rendererOptions unchanged and triggers no warmup', async () => {
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  let preAssemblyGlCalls = 0;
  let assemblyStarted = false;
  const stub = createStubAssemblyFactory({});
  const wrapped = async (opts) => {
    assemblyStarted = true;
    return stub(opts);
  };
  const rr = { initialCapacity: 256 };
  const boot = createRawAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: '<html><body><div>hi</div></body></html>',
      ...RULE_OPTS,
      rendererOptions: rr,
      deps: {
        createAssembly: wrapped,
        getSharedWebGL2: () => {
          if (!assemblyStarted) preAssemblyGlCalls += 1;
          return gl;
        },
      },
    },
  });
  try {
    await boot.init();
    const passed = stub.instances[0].record.options.rendererOptions;
    assert.equal(passed, rr, 'same rendererOptions object forwarded');
    assert.deepEqual(Object.keys(passed), ['initialCapacity'], 'no program/prelinkedBuiltinProgram injected');
    assert.equal(preAssemblyGlCalls, 0, 'custom assembly path never touches warmup GL');
    assert.equal(gl.callsOf('compileShader').length, 0, 'no shader compilation on mock assembly path');
  } finally {
    boot.dispose();
  }
});
