// M764: boot-side SVG plan emission wiring + truthful renderPlanSupported.
//
// Boot stamps the node -> registry-key bridge (`svgResourceOf`) onto the live
// resourceMap: single-tree plan svg node -> registry entry key. The flag
// flips to true ONLY after a presented frame's plan
// actually carried an svg quad (observed on the composite ctx); stub
// assemblies, every-img pages, and pre-emission diagnostics keep it false.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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
  readCoreWasm,
  readFontShaperWasm,
  utf8Bytes,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

const WASM = readFontShaperWasm();
const CORE_WASM = readCoreWasm();
const CORE_V5_BYTES = new Uint8Array(readFileSync(fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
)));
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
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

function extractStyleTexts(html) {
  const out = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  let match;
  while ((match = re.exec(String(html || ''))) !== null) out.push(match[1]);
  return out;
}

const BASE = 'https://games.test/game/index.html';

async function flushAsync(turns = 10) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function bytesResponse(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : utf8Bytes(String(bytes));
  const copy = view.slice();
  return {
    ok: true,
    status: 200,
    arrayBuffer: () => Promise.resolve(copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)),
  };
}

class FakeImage {
  constructor() {
    this.onload = null;
    this.onerror = null;
    this.naturalWidth = 24;
    this.naturalHeight = 24;
    this.width = 24;
    this.height = 24;
  }
  set src(value) {
    this._src = value;
    queueMicrotask(() => { if (typeof this.onload === 'function') this.onload(); });
  }
  get src() { return this._src || ''; }
}

function makeBoot({ factory, envMutate, html = '<html><body></body></html>' } = {}) {
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const env = envBundle.env;
  env.Image = FakeImage;
  env.Blob = class FakeBlob { constructor(parts, opts) { this.parts = parts; this.type = opts && opts.type; } };
  env.createImageBitmap = async (input) => {
    if (input instanceof FakeImage) return { width: 24, height: 24 };
    if (input instanceof env.Blob) return { width: 24, height: 24 };
    throw new Error('decode failed');
  };
  if (envMutate) envMutate(env);
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    shaperWasmBytes: WASM,
    options: {
      html,
      mode: 'webgl2',
      virtualTime: 0,
      evaluator: createRecordingEvaluator().evaluate,
      ...(factory
        ? { deps: { createAssembly: factory } }
        : (() => {
          const baked = bakeCssTextsToPrecompiledTable(extractStyleTexts(html));
          return {
            precompiledRules: baked.bytes,
            keyframes: baked.keyframes,
            coreWasm: CORE_WASM,
          };
        })()),
    },
  });
  return { boot, envBundle, env, gl };
}

// Stub assembly whose renderFrame drives the boot composite hook with a
// synthetic plan ctx (src/air-runtime/m0 ctx shape), letting the test pin
// observation semantics without a GL-backed runtime.
function compositePlanAssembly({ itemsForTick } = {}) {
  return async (assemblyOptions) => {
    const record = { options: assemblyOptions, renderFrameCalls: [] };
    const { buildDocumentFromHtml } = await import('../../src/air-vnode/html-builder.mjs');
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const renderer = {
      beginFrame() { return renderer; },
      drawPlan() { return { drawCalls: 1, instanceCount: 1 }; },
      endFrame() {},
      dispose() {},
    };
    const handle = {
      version: 'm764-stub/1',
      doc,
      root: doc.documentElement,
      renderer,
      record,
      renderFrame(timestamp) {
        record.renderFrameCalls.push(timestamp);
        const ctx = {
          timestamp,
          plan: { items: typeof itemsForTick === 'function' ? itemsForTick(timestamp, record) : (itemsForTick || []), boxes: [] },
          packed: { instanceCount: 0 },
          viewport: { width: 640, height: 480, dpr: 1 },
        };
        if (assemblyOptions.composite && typeof assemblyOptions.composite.composite === 'function') {
          assemblyOptions.composite.composite(ctx);
        }
        return { rendered: true, instanceCount: 1, drawCalls: 1 };
      },
      getStats: () => ({ renders: record.renderFrameCalls.length }),
      diagnostics: () => ({ engine: 'm764-stub' }),
      ready: Promise.resolve({ ok: true }),
      dispose() {},
    };
    return handle;
  };
}

test('m764 boot: bridge stamped on live resourceMap maps assembly svg node to registry key', async () => {
  const html = '<html><body><svg viewBox="0 0 24 24" width="24" height="24"><path d="M8 5v14l11-7z" fill="#fff"/></svg><div>MENU</div></body></html>';
  const { boot } = makeBoot({ html });
  try {
    await boot.init();
    await flushAsync(24);
    assert.ok(boot.svgRegistry, 'svg registry exists');
    const [key] = [...boot.svgRegistry.entries.keys()];
    assert.ok(key, 'svg registered');
    assert.equal(typeof boot.resourceMap.svgResourceOf, 'function', 'bridge stamped on live map');
    // The single-tree plan node is the same live svg node the registry scanned.
    let liveSvg = null;
    const stack = [boot.doc.documentElement];
    while (stack.length && !liveSvg) {
      const n = stack.pop();
      if (n && n.nodeType === 1 && String(n._tagLower || n.tagName || '').toLowerCase() === 'svg') liveSvg = n;
      else if (n && Array.isArray(n.childNodes)) stack.push(...n.childNodes);
    }
    assert.ok(liveSvg, 'live svg node found');
    assert.equal(boot.resourceMap.svgResourceOf(liveSvg), key);
    assert.equal(boot.resourceMap.svgResourceOf({ nodeType: 1 }), null, 'unregistered node resolves null, never invents a key');
    const diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.svg.renderPlanSupported, false, 'no presented svg quad yet -> flag stays false');
  } finally {
    boot.dispose();
  }
});

test('m764 boot: renderPlanSupported flips true only after a presented plan carries an svg quad', async () => {
  const { boot } = makeBoot({
    factory: compositePlanAssembly({
      itemsForTick: (ts) => (ts === 16
        ? [{ kind: 3, role: 'image', rect: [0, 0, 8, 8] }]
        : [{ kind: 3, role: 'svg', rect: [0, 0, 24, 24], resourceId: 'k' }]),
    }),
  });
  try {
    await boot.init();
    await flushAsync(24);
    boot.render(16);
    assert.equal(boot.getDiagnostics().imageResources.svg.renderPlanSupported, false, 'img-only plan does not flip the flag');
    boot.render(32);
    assert.equal(boot.getDiagnostics().imageResources.svg.renderPlanSupported, true, 'presented svg quad flips the flag truthfully');
  } finally {
    boot.dispose();
  }
});

test('m764 boot: real assembly presents inline svg through the plan bridge (svg quad in plan)', async () => {
  const { boot } = makeBoot({
    html: '<html><body><svg id="icon" viewBox="0 0 12 12" style="width:12px;height:12px"><rect width="4" height="4"/></svg></body></html>',
  });
  try {
    await boot.init();
    await flushAsync(24);
    const rendered = boot.render(16);
    assert.equal(rendered.rendered, true);
    const diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.svg.ready, 1, 'svg decoded (M711 chain)');
    assert.equal(diag.svg.error, 0);
    // The real runtime plan is observable through the composite ctx boot last
    // saw; the svg item must be present and the flag truthful.
    const plan = boot.lastComposite && boot.lastComposite.plan;
    const svgItems = plan && Array.isArray(plan.items) ? plan.items.filter((i) => i.role === 'svg') : [];
    assert.equal(svgItems.length, 1, 'plan carries exactly one svg quad for the inline icon');
    assert.deepEqual(svgItems[0].rect, [0, 0, 12, 12]);
    assert.equal(typeof svgItems[0].textureRef, 'number');
    assert.ok(svgItems[0].textureRef >= 0x10000);
    assert.equal(plan.images.filter((i) => i.resourceId && String(i.resourceId).startsWith('svg:')).length, 1);
    assert.equal(diag.svg.renderPlanSupported, true, 'flag flips after the presented svg frame');
  } finally {
    boot.dispose();
  }
});

test('m764 boot: pages without inline svg keep renderPlanSupported false after rendering', async () => {
  const { boot } = makeBoot({ html: '<html><body><div>MENU</div></body></html>' });
  try {
    await boot.init();
    await flushAsync(24);
    const rendered = boot.render(16);
    assert.equal(rendered.rendered, true);
    assert.equal(boot.getDiagnostics().imageResources.svg.renderPlanSupported, false);
  } finally {
    boot.dispose();
  }
});
