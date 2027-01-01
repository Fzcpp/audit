// M1067: bare `getComputedStyle(el)` inside `--steps-file` `eval` steps must
// resolve to the game virtual window's computed-style service rather than the
// host window's native `getComputedStyle` (which brand-rejects virtual
// VElement with `parameter 1 is not of type Element`). M978's `window` ->
// host globalThis binding and `document` / `gameWindow` / `win` / `boot`
// aliases stay intact, and host globals are never mutated outside eval scope.
//
// Pure Node, fake CDP + vm + real virtual webhost only: no Chrome is launched.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import {
  executeRunnerSteps,
  sanitizeSteps,
  STEP_EVAL_WRAPPER_EXPRESSION,
} from '../../tools/air-sample-runner/run-sample.mjs';
import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

// The VNode style proxy is kernel-only, so inline `style.setProperty` on the
// virtual document needs an inline core provider bound for this suite.
const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(fs.readFileSync(CORE_WASM_URL))),
  {},
);
const coreBinding = { exports: coreInstance.exports, memory: coreInstance.exports.memory };
const initialInlineProvider = getInlineCoreAdapterProvider();
before(() => {
  setInlineCoreAdapterProvider(createInlineCoreAdapter(coreBinding));
});
after(() => {
  setInlineCoreAdapterProvider(initialInlineProvider);
});

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

function makeRealVirtualWorld() {
  const gameDoc = buildDocumentFromHtml(
    '<html><head></head><body>'
      + '<div id="tutorial" class="tutorial-box">Tap to start!</div>'
      + '<div id="hud" class="hud">Score 3</div>'
      + '</body></html>',
  );
  const gameWebhost = createAirWebHost({
    doc: gameDoc,
    viewport: { width: 1000, height: 900, dpr: 1 },
    precompiledRules: encodePrecompiledRules(bakeCssTextsToPrecompiledTable([
      '.tutorial-box { display: flex; color: rgb(10, 20, 30); }'
        + '.hud { display: grid; color: rgb(200, 100, 50); }',
    ]).table),
    styleKernelBinding: coreBinding,
  });
  const tutorialEl = gameWebhost.window.document.getElementById('tutorial');
  tutorialEl.style.setProperty('opacity', '0.5');

  const hostCalls = [];
  const hostDocument = {
    getElementById: () => null,
    querySelector: () => null,
  };
  // Brand-checking host getComputedStyle mirroring Chrome's native window
  // method: rejects VElement and only accepts host elements.
  const hostElement = { nodeType: 1, tagName: 'DIV', id: 'host-only' };
  function hostGetComputedStyle(el) {
    hostCalls.push(el);
    if (el !== hostElement) {
      throw new TypeError("Failed to execute 'getComputedStyle' on 'Window': parameter 1 is not of type 'Element'.");
    }
    return { display: 'block', getPropertyValue: () => 'host-value' };
  }
  const hostGetComputedStyleOriginal = hostGetComputedStyle;

  const sandbox = { console, JSON, Promise, setTimeout, clearTimeout };
  sandbox.window = {
    document: hostDocument,
    getComputedStyle: hostGetComputedStyle,
    __airSampleBoot: { window: gameWebhost.window, webhost: gameWebhost },
    __airSample: { mode: 'host-marker', frameCount: 7 },
  };
  sandbox.globalThis = sandbox.window;
  sandbox.getComputedStyle = hostGetComputedStyle;
  vm.createContext(sandbox);

  return {
    sandbox,
    hostElement,
    hostDocument,
    gameDoc,
    gameWebhost,
    tutorialEl,
    hostCalls,
    getHostGetComputedStyle: () => sandbox.getComputedStyle,
    hostGetComputedStyleOriginal,
    dispose: () => { try { gameWebhost.dispose(); } catch { /* ignore */ } },
  };
}

async function runEvalWrapper(world, expr) {
  world.sandbox.window.__airSampleStepEvalExpr = expr;
  const value = await vm.runInContext(STEP_EVAL_WRAPPER_EXPRESSION, world.sandbox, { timeout: 2000 });
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function makeVmCdp(world) {
  const calls = [];
  return {
    calls,
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      const expr = String(params.expression || '');
      if (method === 'Runtime.evaluate') {
        if (expr.startsWith('window.__airSampleStepEvalExpr = ')) {
          const literal = expr.slice('window.__airSampleStepEvalExpr = '.length).replace(/;$/, '');
          world.sandbox.window.__airSampleStepEvalExpr = JSON.parse(literal);
          return { result: { value: undefined } };
        }
        if (expr === STEP_EVAL_WRAPPER_EXPRESSION) {
          const value = await vm.runInContext(expr, world.sandbox, { timeout: 2000 });
          return { result: { value: value === undefined ? value : JSON.parse(JSON.stringify(value)) } };
        }
        return { result: { value: null } };
      }
      return {};
    },
  };
}

test('m1067: pre-fix host-only bare getComputedStyle would brand-reject the virtual element (non-vacuous baseline)', () => {
  const world = makeRealVirtualWorld();
  try {
    assert.throws(() => world.sandbox.getComputedStyle(world.tutorialEl), /parameter 1 is not of type 'Element'/);
    assert.equal(world.hostCalls.length, 1);
    assert.equal(world.hostCalls[0], world.tutorialEl);
  } finally {
    world.dispose();
  }
});

test('m1067: bare getComputedStyle(virtualEl) in wrapper uses virtual service (.display, getPropertyValue) and never calls host', async () => {
  const world = makeRealVirtualWorld();
  try {
    const display = await runEvalWrapper(world, "getComputedStyle(document.getElementById('tutorial')).display");
    assert.equal(display, 'flex');
    const color = await runEvalWrapper(world, "getComputedStyle(document.getElementById('tutorial')).getPropertyValue('color')");
    assert.equal(color, 'rgb(10, 20, 30)');
    const opacity = await runEvalWrapper(world, "getComputedStyle(document.getElementById('tutorial')).getPropertyValue('opacity')");
    assert.equal(opacity, '0.5');
    const multi = await runEvalWrapper(
      world,
      "(() => { const s = getComputedStyle(document.getElementById('hud')); return { display: s.display, color: s.getPropertyValue('color') }; })()",
    );
    assert.deepEqual(multi, { display: 'grid', color: 'rgb(200, 100, 50)' });
    assert.equal(world.hostCalls.length, 0, 'host getComputedStyle never invoked for virtual elements');
  } finally {
    world.dispose();
  }
});

test('m1067: bare getComputedStyle forwards pseudo argument and virtual getComputedStyle receiver is bound', async () => {
  const world = makeRealVirtualWorld();
  try {
    const seen = [];
    const realGcs = world.gameWebhost.window.getComputedStyle;
    world.gameWebhost.window.getComputedStyle = function spyGcs(el, pseudo) {
      seen.push({ thisIsVirtualWindow: this === world.gameWebhost.window, pseudo: pseudo === undefined ? 'UNDEF' : pseudo });
      return realGcs(el, pseudo);
    };
    const one = await runEvalWrapper(world, "getComputedStyle(document.getElementById('tutorial')).display");
    assert.equal(one, 'flex');
    const two = await runEvalWrapper(world, "getComputedStyle(document.getElementById('tutorial'), '::before') !== undefined");
    assert.equal(two, true);
    assert.deepEqual(seen, [
      { thisIsVirtualWindow: true, pseudo: 'UNDEF' },
      { thisIsVirtualWindow: true, pseudo: '::before' },
    ]);
  } finally {
    world.dispose();
  }
});

test('m1067: M978 bindings stay intact (window host __airSample, document virtual, gameWindow/win/boot aliases)', async () => {
  const world = makeRealVirtualWorld();
  try {
    assert.equal(await runEvalWrapper(world, 'window.__airSample.mode'), 'host-marker');
    assert.equal(await runEvalWrapper(world, 'window.__airSample.frameCount'), 7);
    assert.equal(await runEvalWrapper(world, 'window === globalThis'), true);
    assert.equal(await runEvalWrapper(world, 'win === gameWindow && boot.window === gameWindow'), true);
    assert.equal(await runEvalWrapper(world, "document === gameWindow.document && document.getElementById('tutorial') !== null"), true);
    assert.equal(await runEvalWrapper(world, "win.getComputedStyle(document.getElementById('tutorial')).display"), 'flex');
    assert.equal(await runEvalWrapper(world, "gameWindow.getComputedStyle(document.getElementById('tutorial')).getPropertyValue('color')"), 'rgb(10, 20, 30)');
  } finally {
    world.dispose();
  }
});

test('m1067: explicit host window.getComputedStyle stays host-bound and records ok:false on virtual element without mutating host globals', async () => {
  const world = makeRealVirtualWorld();
  try {
    world.sandbox.window.__hostOnlyEl = world.hostElement;
    const hostWinGcsBefore = world.sandbox.window.getComputedStyle;
    const hostGlobalGcsBefore = world.sandbox.getComputedStyle;

    const hostOk = await runEvalWrapper(world, "window.getComputedStyle(window.__hostOnlyEl).display");
    assert.equal(hostOk, 'block');

    const hostOnVirtual = await runEvalWrapper(world, "window.getComputedStyle(document.getElementById('tutorial')).display");
    assert.equal(hostOnVirtual.__airEvalError, true);
    assert.match(hostOnVirtual.error, /parameter 1 is not of type 'Element'/);

    assert.equal(world.sandbox.window.getComputedStyle, hostWinGcsBefore, 'host window.getComputedStyle unchanged');
    assert.equal(world.sandbox.getComputedStyle, hostGlobalGcsBefore, 'host global getComputedStyle unchanged');
    assert.equal(typeof hostWinGcsBefore, 'function');
    assert.equal(typeof hostGlobalGcsBefore, 'function');
  } finally {
    world.dispose();
  }
});

test('m1067: bare getComputedStyle binding is local to wrapper evaluation (outside vm global and later scripts stay untouched)', async () => {
  const world = makeRealVirtualWorld();
  try {
    const hostWinGcsBefore = world.sandbox.window.getComputedStyle;
    const hostGlobalGcsBefore = world.sandbox.getComputedStyle;
    await runEvalWrapper(world, "getComputedStyle(document.getElementById('tutorial')).display");
    assert.equal(world.sandbox.window.getComputedStyle, hostWinGcsBefore);
    assert.equal(world.sandbox.getComputedStyle, hostGlobalGcsBefore);
    const bareOutside = await vm.runInContext('getComputedStyle === window.getComputedStyle', world.sandbox);
    assert.equal(bareOutside, true);
  } finally {
    world.dispose();
  }
});

test('m1067: virtual service errors on bad input surface as __airEvalError (not silent swallow, not host type error)', async () => {
  const world = makeRealVirtualWorld();
  try {
    const res = await runEvalWrapper(world, 'getComputedStyle(null)');
    assert.equal(res.__airEvalError, true);
    assert.equal(res.name, 'TypeError');
    assert.match(res.error, /getComputedStyle requires an Element/);
    assert.doesNotMatch(res.error, /parameter 1 is not of type/);
  } finally {
    world.dispose();
  }
});

test('m1067: executeRunnerSteps eval end-to-end: bare getComputedStyle works, throwing step records ok:false, subsequent steps still run', async () => {
  await withTempDir('air-sample-m1067-', async (tmpDir) => {
    const world = makeRealVirtualWorld();
    try {
      const cdp = makeVmCdp(world);
      const steps = sanitizeSteps([
        { type: 'eval', expr: "getComputedStyle(document.getElementById('tutorial')).display" },
        { type: 'eval', expr: "getComputedStyle(document.getElementById('tutorial')).getPropertyValue('color')" },
        { type: 'eval', expr: "getComputedStyle(document.getElementById('hud')).display" },
        { type: 'eval', expr: "(() => { throw new Error('after-gcs-boom'); })()" },
        { type: 'eval', expr: "getComputedStyle(null)" },
        { type: 'eval', expr: "window.getComputedStyle(document.getElementById('tutorial')).display" },
        { type: 'eval', expr: "window.__airSample.mode" },
        { type: 'eval', expr: "getComputedStyle(document.getElementById('hud')).getPropertyValue('color')" },
      ]);
      assert.equal(steps.every((s) => s.ok === true), true);

      const out = await executeRunnerSteps({
        cdp, sessionId: 's1', width: 1000, height: 900, outDir: tmpDir,
        sleep: () => Promise.resolve(),
      }, steps);

      assert.equal(out.steps.length, 8);
      assert.equal(out.steps[0].ok, true, JSON.stringify(out.steps[0]));
      assert.equal(out.steps[0].result, 'flex');
      assert.equal(out.steps[1].ok, true);
      assert.equal(out.steps[1].result, 'rgb(10, 20, 30)');
      assert.equal(out.steps[2].ok, true);
      assert.equal(out.steps[2].result, 'grid');

      assert.equal(out.steps[3].ok, false);
      assert.match(out.steps[3].error, /after-gcs-boom/);
      assert.equal(out.steps[4].ok, false);
      assert.match(out.steps[4].error, /getComputedStyle requires an Element/);
      assert.equal(out.steps[5].ok, false);
      assert.match(out.steps[5].error, /parameter 1 is not of type 'Element'/);

      assert.equal(out.steps[6].ok, true, 'steps continue after eval errors');
      assert.equal(out.steps[6].result, 'host-marker');
      assert.equal(out.steps[7].ok, true);
      assert.equal(out.steps[7].result, 'rgb(200, 100, 50)');
    } finally {
      world.dispose();
    }
  });
});

test('m1067: fallback ladder — webhost.getComputedStyle, webhost.computedStyleService, doc.defaultView, and host fallback when no game window', async () => {
  function makeSandboxWithBoot(boot, hostDoc = { getElementById: () => null }) {
    const sandbox = {
      console, JSON, Promise, setTimeout, clearTimeout,
    };
    const hostGcsCalls = [];
    sandbox.window = {
      document: hostDoc,
      getComputedStyle: (el) => { hostGcsCalls.push(el); return { display: 'host-display', source: 'host' }; },
      __airSampleBoot: boot,
    };
    sandbox.getComputedStyle = sandbox.window.getComputedStyle;
    sandbox.globalThis = sandbox.window;
    vm.createContext(sandbox);
    return { sandbox, hostGcsCalls, world: { sandbox } };
  }

  const el = { tagName: 'DIV', nodeType: 1, id: 'e', textContent: '', className: '' };
  const docWithEl = { getElementById: () => el };

  // 1) boot.webhost.getComputedStyle (when boot.window.getComputedStyle is absent)
  {
    const calls = [];
    const { hostGcsCalls, world } = makeSandboxWithBoot({
      window: { document: docWithEl },
      webhost: {
        getComputedStyle: (e, p) => {
          calls.push([e === el, p === undefined]);
          return { display: 'flex-wh', getPropertyValue: (k) => `wh:${k}` };
        },
      },
    });
    assert.equal(await runEvalWrapper(world, "getComputedStyle(document.getElementById('e')).display"), 'flex-wh');
    assert.equal(await runEvalWrapper(world, "getComputedStyle(document.getElementById('e')).getPropertyValue('opacity')"), 'wh:opacity');
    assert.equal(hostGcsCalls.length, 0);
    assert.deepEqual(calls, [[true, true], [true, true]]);
  }

  // 2) boot.webhost.computedStyleService.getComputedStyle
  {
    const cssCalls = [];
    const { sandbox, hostGcsCalls, world } = makeSandboxWithBoot({
      window: { document: docWithEl },
      webhost: {
        computedStyleService: {
          getComputedStyle(e, p) {
            cssCalls.push({ selfIsService: this === sandbox.window.__airSampleBoot.webhost.computedStyleService, e, p });
            return { display: 'grid-css', getPropertyValue: (k) => `css:${k}` };
          },
        },
      },
    });
    assert.equal(await runEvalWrapper(world, "getComputedStyle(document.getElementById('e')).display"), 'grid-css');
    assert.equal(await runEvalWrapper(world, "getComputedStyle(document.getElementById('e'), '::after').getPropertyValue('x')"), 'css:x');
    assert.equal(hostGcsCalls.length, 0);
    assert.equal(cssCalls.length, 2);
    assert.equal(cssCalls[0].selfIsService, true);
    assert.equal(cssCalls[1].p, '::after');
  }

  // 3) doc.defaultView.getComputedStyle when webhost lacks getComputedStyle
  {
    const viewCalls = [];
    const doc = {
      defaultView: { getComputedStyle: (e) => { viewCalls.push(e); return { display: 'block-dv', getPropertyValue: () => 'dv' }; } },
      getElementById: () => el,
    };
    const { hostGcsCalls, world } = makeSandboxWithBoot({ webhost: { document: doc } });
    assert.equal(await runEvalWrapper(world, "getComputedStyle(document.getElementById('e')).display"), 'block-dv');
    assert.equal(hostGcsCalls.length, 0);
    assert.deepEqual(viewCalls, [el]);
  }

  // 4) No virtual getComputedStyle anywhere: falls back to host window.getComputedStyle (host elements keep working)
  {
    const hostDoc = {
      getElementById: () => ({ tagName: 'DIV', nodeType: 1, id: 'host-el' }),
    };
    const { sandbox, hostGcsCalls, world } = makeSandboxWithBoot(null, hostDoc);
    assert.equal(await runEvalWrapper(world, "getComputedStyle(document.getElementById('host-el')).display"), 'host-display');
    assert.equal(hostGcsCalls.length, 1);
  }
});
