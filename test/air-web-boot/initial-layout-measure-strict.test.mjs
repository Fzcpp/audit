import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createFakeEnv,
  createMockGL2,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  readCoreWasm,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

const CORE_WASM = readCoreWasm();
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
const INLINE_CORE_ADAPTER = createInlineCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const ORIGINAL_INLINE_PROVIDER = getInlineCoreAdapterProvider();

test.before(() => {
  setInlineCoreAdapterProvider(() => INLINE_CORE_ADAPTER);
});

test.after(() => {
  setInlineCoreAdapterProvider(ORIGINAL_INLINE_PROVIDER);
});

const HTML = '<html><head><style>html,body{margin:0}#game{display:block;width:100%;height:100%}</style></head>'
  + '<body><canvas id="game"></canvas><div id="label" style="font-size:20px">AB</div><script>watch</script></body></html>';

function buildWideTestFontAsset() {
  const codePoints = [];
  for (let cp = 0x20; cp <= 0x7e; cp += 1) codePoints.push(cp);
  return encodeFontAsset({
    version: 2,
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    faceIndex: 0,
    fontHash: 0x05ec1735,
    codePoints,
    advancesUnits: codePoints.map(() => 900),
  });
}

function runWithAssembly(configureHandle, options = {}) {
  const baseStub = createStubAssemblyFactory({
    buildLayoutNodes() {
      return new Map();
    },
  });
  const seen = {
    resizeRects: [],
    measureCalls: [],
    layoutContexts: [],
  };
  const createAssembly = async (assemblyOptions) => {
    const handle = await baseStub(assemblyOptions);
    if (assemblyOptions.doc) {
      handle.doc = assemblyOptions.doc;
      handle.root = assemblyOptions.doc.documentElement;
    }
    const originalLayoutTree = handle.layoutEngine.layoutTree.bind(handle.layoutEngine);
    handle.layoutEngine.layoutTree = (rootNode, ctx) => {
      seen.layoutContexts.push({ rootNode, ctx });
      if (options.propagateThrow === true) {
        return ctx.measureTextRun({ text: 'AB', style: { fontSize: 20, lineHeight: 30 } });
      }
      if (options.measureInsideLayout !== false && ctx && typeof ctx.measureTextRun === 'function') {
        ctx.measureTextRun({
          text: 'AB',
          style: { fontSize: 20, lineHeight: 30 },
          record: null,
        });
      }
      return originalLayoutTree(rootNode, ctx);
    };
    if (configureHandle) configureHandle(handle, seen, assemblyOptions);
    return handle;
  };

  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      win.addEventListener('resize', () => {
        const label = win.document.getElementById('label');
        seen.resizeRects.push(label ? label.getBoundingClientRect() : null);
      });
    },
  });

  const boot = createAirGameBoot({
    env: createFakeEnv({ gl: createMockGL2({}) }).env,
    baseUrl: undefined,
    viewport: { width: 800, height: 600, dpr: 1 },
    options: {
      html: HTML,
      evaluator: evaluator.evaluate,
      deps: { createAssembly },
      ...options.bootOptions,
    },
  });
  return { boot, seen };
}

test('measureTextRun calls fontEngine.measureText(text, style, inp) directly and returns real non-0.5em metrics and lines', async () => {
  const lines = [{ x: 1, y: 2, w: 123.4, h: 25.6 }];
  const { boot, seen } = runWithAssembly((handle, s) => {
    handle.fontEngine = {
      measureText(text, style, extra) {
        s.measureCalls.push({ thisArg: this, text, style, extra });
        return { width: 123.4, height: 25.6, lines };
      },
    };
  });
  try {
    await boot.init();
    assert.equal(boot.state, 'ready');
    assert.equal(boot.initialLayout.layoutRan, true);
    assert.equal(boot.initialLayout.resizeNotified, true);
    assert.equal(boot.getErrors().filter((e) => e.phase === 'initial-layout').length, 0);
    assert.ok(seen.measureCalls.length >= 1);
    const fontEngine = boot.runtimeHandle.fontEngine;
    for (const call of seen.measureCalls) {
      assert.equal(call.thisArg, fontEngine);
      assert.equal(call.text, 'AB');
      assert.deepEqual(call.style, { fontSize: 20, lineHeight: 30 });
      assert.equal(call.extra.text, 'AB');
      assert.equal(call.extra.style, call.style);
    }
    const direct = seen.layoutContexts[0].ctx.measureTextRun({ text: 'AB', style: { fontSize: 20, lineHeight: 30 } });
    assert.deepEqual(direct, { width: 123.4, height: 25.6, lines });
    assert.notEqual(direct.width, 2 * 20 * 0.5, 'not 0.5em guessed width (20)');
    assert.notEqual(direct.height, 20 * 1.2, 'not 1.2em guessed height (24)');
    assert.notEqual(direct.width, 0);
  } finally {
    boot.dispose();
  }
});

test('measureTextRun keeps finite non-negative normalization (negative -> 0, height 0 preserved) and lines pass-through', async () => {
  const { boot, seen } = runWithAssembly((handle, s) => {
    handle.fontEngine = {
      measureText(text, style, extra) {
        s.measureCalls.push({ text, style, extra });
        return { width: -5, height: 0, lines: [] };
      },
    };
  });
  try {
    await boot.init();
    assert.equal(boot.initialLayout.layoutRan, true);
    const direct = seen.layoutContexts[0].ctx.measureTextRun({ text: 'Z', style: { fontSize: 40 } });
    assert.deepEqual(direct, { width: 0, height: 0, lines: [] });
    assert.ok(seen.measureCalls.some((c) => c.text === 'Z' && c.style.fontSize === 40 && c.extra.text === 'Z'));
  } finally {
    boot.dispose();
  }
});

test('missing fontEngine or non-function fontEngine.measureText skips initial layout with INITIAL_LAYOUT_FONT_ENGINE_MISSING and no guessed boxes', async () => {
  for (const mode of ['no-font-engine', 'no-measure-fn', 'null-font-engine']) {
    const { boot, seen } = runWithAssembly((handle) => {
      if (mode === 'no-font-engine') {
        delete handle.fontEngine;
      } else if (mode === 'null-font-engine') {
        handle.fontEngine = null;
      } else {
        handle.fontEngine = { notMeasure: true };
      }
    }, {
      measureInsideLayout: false,
      propagateThrow: true,
    });

    try {
      await boot.init();
      assert.equal(boot.state, 'ready', `${mode}: boot still reaches ready`);
      assert.deepEqual(boot.initialLayout, { mode: 'webgl2', layoutRan: false, resizeNotified: true });
      const phaseErrors = boot.getErrors().filter((e) => e.phase === 'initial-layout');
      assert.equal(phaseErrors.length, 1, `${mode}: one initial-layout error recorded`);
      assert.equal(phaseErrors[0].code, 'INITIAL_LAYOUT_FONT_ENGINE_MISSING');
      const label = boot.doc.getElementById('label');
      const rect = label.getBoundingClientRect();
      assert.equal(rect.width, 0, `${mode}: no 0.5em guessed box width (2 * 20 * 0.5 = 20)`);
      assert.equal(rect.height, 0, `${mode}: no 1.2em guessed box height (20 * 1.2 = 24)`);
      assert.equal(boot.lastFrame, null, `${mode}: no failed initial frame`);
      assert.ok(seen.resizeRects.length >= 1, `${mode}: resize notification still runs`);
      assert.equal(boot.getErrors().some((e) => e.phase === 'loop' || e.phase === 'frame' || e.phase === 'init'), false);
    } finally {
      boot.dispose();
    }
  }
});

test('fontEngine.measureText throwing is not swallowed: outer layoutTree catch records pushError(initial-layout) and skips guessed boxes', async () => {
  const boom = new Error('FONT_SHAPER_BOOM_1234');
  boom.code = 'BOOM_SHAPER_CODE';
  let measuredCalls = 0;
  const { boot, seen } = runWithAssembly((handle) => {
    handle.fontEngine = {
      measureText() {
        measuredCalls += 1;
        throw boom;
      },
    };
  }, {
    propagateThrow: true,
  });
  try {
    await boot.init();
    assert.equal(boot.state, 'ready', 'boot.init resolves ready');
    assert.equal(boot.initialLayout.layoutRan, false);
    assert.ok(measuredCalls >= 1, 'measureText was invoked');
    const phaseErrors = boot.getErrors().filter((e) => e.phase === 'initial-layout');
    assert.equal(phaseErrors.length, 1);
    assert.equal(phaseErrors[0].message, 'FONT_SHAPER_BOOM_1234');
    assert.equal(phaseErrors[0].code, 'BOOM_SHAPER_CODE');
    assert.equal(boot.getErrors().some((e) => e.phase === 'loop' || e.phase === 'frame' || e.phase === 'init'), false);
    const rect = boot.doc.getElementById('label').getBoundingClientRect();
    assert.equal(rect.width, 0);
    assert.equal(rect.height, 0);
    assert.equal(boot.lastFrame, null);
    assert.ok(seen.resizeRects.length >= 1, 'resize notification still dispatched after skipped initial layout');
  } finally {
    boot.dispose();
  }
});

test('non-finite or non-object measureText results fail closed via INITIAL_LAYOUT_MEASURE_INVALID rather than fake 0x0 boxes', async () => {
  for (const bad of [undefined, null, 'nope', { width: NaN, height: 20 }, { width: 50, height: Infinity }]) {
    const { boot } = runWithAssembly((handle) => {
      handle.fontEngine = {
        measureText() {
          return bad;
        },
      };
    }, { propagateThrow: true });
    try {
      await boot.init();
      assert.equal(boot.state, 'ready');
      assert.equal(boot.initialLayout.layoutRan, false);
      const phaseErrors = boot.getErrors().filter((e) => e.phase === 'initial-layout');
      assert.equal(phaseErrors.length, 1);
      assert.equal(phaseErrors[0].code, 'INITIAL_LAYOUT_MEASURE_INVALID');
      assert.equal(boot.doc.getElementById('label').getBoundingClientRect().width, 0);
    } finally {
      boot.dispose();
    }
  }
});

test('FontAsset-backed font engine drives real measured widths and line heights through initial layout measureTextRun', async () => {
  const fontBytes = buildWideTestFontAsset();
  const realFontEngine = createAssemblyFontEngine({ fontAsset: fontBytes });
  const origMeasure = realFontEngine.measureText.bind(realFontEngine);
  const measureCalls = [];
  realFontEngine.measureText = (text, style, extra) => {
    const out = origMeasure(text, style, extra);
    measureCalls.push({ text, style, out });
    return out;
  };

  const css = 'html,body{margin:0}#label{font-size:20px;line-height:31px;white-space:nowrap}';
  const html = `<html><head><style>${css}</style></head>`
    + '<body><canvas id="game" style="width:100%;height:100%"></canvas><div id="label">AB</div><script>watch</script></body></html>';
  const baked = bakeCssTextsToPrecompiledTable([css]);
  const measuredDuringResize = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.addEventListener('resize', () => {
        const el = record.win.document.getElementById('label');
        measuredDuringResize.push(el ? el.getBoundingClientRect() : null);
      });
    },
  });

  const baseFactory = createStubAssemblyFactory();
  const createAssembly = async (assemblyOptions) => {
    const handle = await baseFactory(assemblyOptions);
    handle.doc = assemblyOptions.doc;
    handle.root = assemblyOptions.doc.documentElement;
    const realEngine = createLayoutEngine({ measureTextRun: null });
    handle.layoutEngine = {
      layoutTree(rootNode, ctx) {
        const labelNode = rootNode && rootNode.ownerDocument
          ? rootNode.ownerDocument.getElementById('label')
          : null;
        const measuredLabel = ctx.measureTextRun({
          text: 'AB',
          style: { fontSize: 20, lineHeight: 31 },
          record: null,
        });
        const result = realEngine.layoutTree(rootNode, ctx);
        if (labelNode && measuredLabel && result && result.nodes instanceof Map) {
          result.nodes.set(labelNode, {
            x: 0,
            y: 0,
            w: measuredLabel.width,
            h: measuredLabel.height,
            width: measuredLabel.width,
            height: measuredLabel.height,
          });
        }
        return result;
      },
    };
    handle.fontEngine = realFontEngine;
    handle.renderFrame = () => ({ rendered: true, instanceCount: 0, drawCalls: 0 });
    return handle;
  };

  const boot = createAirGameBoot({
    env: createFakeEnv({ gl: createMockGL2({}) }).env,
    baseUrl: undefined,
    viewport: { width: 800, height: 600, dpr: 1 },
    options: {
      html,
      evaluator: evaluator.evaluate,
      fontAsset: fontBytes,
      precompiledRules: baked.bytes,
      keyframes: baked.keyframes,
      coreWasm: CORE_WASM,
      deps: { createAssembly },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.state, 'ready');
    assert.equal(boot.initialLayout.layoutRan, true, 'initial layout succeeds with real fontEngine.measureText');
    assert.equal(boot.getErrors().filter((e) => e.phase === 'initial-layout').length, 0);
    assert.ok(measureCalls.length > 0, 'initial layout consulted fontEngine.measureText');
    assert.ok(measureCalls.some((c) => c.text.includes('AB') || c.text === 'A' || c.text === 'B'), 'label text measured');
    const realRect = measuredDuringResize[measuredDuringResize.length - 1];
    assert.ok(realRect, 'resize listener observed layout boxes');
    assert.ok(realRect.width > 20, `0.9em advance gives width ${realRect.width} > 0.5em guess 20`);
    assert.ok(Math.abs(realRect.height - 31) < 1, `explicit line-height 31px used, got ${realRect.height} (1.2em guess would be 24)`);
  } finally {
    boot.dispose();
    realFontEngine.dispose();
  }
});

test('boot.mjs source guard: no swallowed measureText estimate, LF endings, zero node: imports', () => {
  const src = readFileSync(fileURLToPath(new URL('../../src/air-web-boot/boot.mjs', import.meta.url)), 'utf8');
  assert.equal(src.includes('\r'), false, 'boot.mjs stays LF');
  assert.equal(/from\s+['"]node:/.test(src), false, 'boot.mjs has zero node: imports');
  assert.equal(/text\.length\s*\*\s*fontSize\s*\*\s*0\.5/.test(src), false, '0.5em width estimate removed');
  assert.equal(/fontSize\s*\*\s*1\.2/.test(src), false, '1.2em height estimate removed');
  assert.equal(src.includes('Fall through to the deterministic size-based estimate'), false, 'swallow comment removed');
});
