// M482 (S5-D2): the JS render-plan planner is retired from src.
//
// Pins:
//   - src/air-runtime/render-plan.mjs does not exist, no src module imports it,
//     and the index barrel no longer re-exports it;
//   - the moved planner lives in test/air-runtime/oracle/render-plan-oracle.mjs
//     and still builds a plan (gradient builder + buildRenderPlan + exports map);
//   - runtime deps.renderPlanMode defaults to and only accepts 'kernel': an
//     explicit 'js' (or any other value) fails closed with a typed
//     RenderPlanKernelError (INVALID_OPTIONS) at option normalization;
//   - the kernel default path is configured: without a core the frame fails
//     closed KERNEL_UNAVAILABLE, with a dist-v3 core binding it builds through
//     adapter.buildPlan and never touches a JS fallback.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  createAirRuntime,
  RUNTIME_KERNEL_ERROR_CODES,
  RuntimeRenderPlanKernelError,
} from '../../src/air-runtime/runtime.mjs';
import {
  createRenderPlanCoreAdapter,
  isRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
import {
  RENDER_PLAN_EXPORTS,
  buildRenderPlan,
  createGradientTableBuilder,
} from './oracle/render-plan-oracle.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(TEST_DIR, '../../src');
const AIR_RUNTIME_DIR = path.join(SRC_DIR, 'air-runtime');

const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const V3_CORE = instantiate(V3_WASM);

function walkMjs(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMjs(full, out);
    else if (entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

function makeRig(options = {}) {
  let nextId = 1;
  const el = (tag, cls) => ({
    nodeType: 1,
    nodeId: nextId++,
    tagName: tag.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  });
  const root = el('div', 'root');
  const card = el('div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const baseResolver = new StyleResolver();
  baseResolver.setRules([
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: { 'background-color': 'rgb(200, 100, 50)' } },
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
  ]);
  let lastResult = null;
  const styleResolver = {
    styleOf(node) {
      return lastResult && lastResult.styles ? lastResult.styles.get(node) || null : null;
    },
    resolveTree(rootNode, ctx) {
      lastResult = baseResolver.resolveTree(rootNode, { viewport: ctx && ctx.viewport });
      return lastResult;
    },
    resolveDirty(nodes, ctx) {
      lastResult = baseResolver.resolveDirty(nodes, { viewport: ctx && ctx.viewport });
      return lastResult;
    },
    getStyleRecordV2(node, pseudo) {
      return baseResolver.getStyleRecordV2(node, pseudo);
    },
    getStyleRecordV2SideTables() {
      return baseResolver.getStyleRecordV2SideTables();
    },
  };
  const deps = {
    styleResolver,
    layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
    renderer: { drawPlan: (input, packed) => ({ drawCalls: 1, instanceCount: packed.instanceCount }) },
    viewport: VP,
    now: () => 1000,
  };
  if (options.mode !== undefined) deps.renderPlanMode = options.mode;
  if (options.deps) Object.assign(deps, options.deps);
  const runtime = createAirRuntime(deps);
  runtime.init({ root });
  return { runtime, root, card };
}

test('M482: src/air-runtime/render-plan.mjs is deleted and nothing in src imports it', () => {
  assert.equal(existsSync(path.join(AIR_RUNTIME_DIR, 'render-plan.mjs')), false, 'render-plan.mjs must not exist in src');
  const files = walkMjs(SRC_DIR);
  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    assert.doesNotMatch(
      raw,
      /from\s*['"][^'"]*render-plan\.mjs['"]/,
      `${path.relative(SRC_DIR, file)} must not import render-plan.mjs`,
    );
    assert.doesNotMatch(
      raw,
      /import\s*\(\s*['"][^'"]*render-plan\.mjs['"]\s*\)/,
      `${path.relative(SRC_DIR, file)} must not dynamically import render-plan.mjs`,
    );
  }
  const index = readFileSync(path.join(AIR_RUNTIME_DIR, 'index.mjs'), 'utf8');
  assert.doesNotMatch(index, /export \* from '\.\/render-plan\.mjs'/, 'index barrel must not re-export render-plan.mjs');
  assert.match(index, /export \* from '\.\/render-plan-core\.mjs'/, 'index barrel keeps the kernel partition');
  assert.match(index, /export \* from '\.\/render-plan-base\.mjs'/);
  assert.match(index, /export \* from '\.\/render-plan-style\.mjs'/);
});

test('M482: runtime.mjs has no JS planner import or buildRenderPlan call site', () => {
  const runtime = readFileSync(path.join(AIR_RUNTIME_DIR, 'runtime.mjs'), 'utf8');
  assert.doesNotMatch(runtime, /from '\.\/render-plan\.mjs'/, 'runtime must not import the retired planner');
  assert.doesNotMatch(runtime, /\bcreateGradientTableBuilder\b/, 'runtime must not build a JS gradient table');
  assert.doesNotMatch(runtime, /\bbuildRenderPlan\s*\(/, 'runtime must not call the JS planner');
  assert.match(runtime, /from '\.\/render-plan-core\.mjs'/);
  assert.match(runtime, /\bcreateRenderPlanCoreAdapter\b/);
  assert.match(runtime, /\bkernelAdapter\.buildPlan\(planInput\)/);
});

test('M482: moved JS planner oracle loads and still builds a plan', () => {
  assert.equal(typeof buildRenderPlan, 'function');
  assert.equal(typeof createGradientTableBuilder, 'function');
  assert.equal(typeof RENDER_PLAN_EXPORTS.buildRenderPlan, 'function');
  assert.equal(typeof RENDER_PLAN_EXPORTS.createGradientTableBuilder, 'function');
  assert.equal(typeof RENDER_PLAN_EXPORTS.normalizeStyle, 'function');

  const textNode = { nodeType: 3, nodeId: 3, textContent: 'Hi' };
  const child = { nodeId: 2, tagName: 'DIV', childNodes: [textNode] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [child] };
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 100, height: 80 }],
    [child, { x: 10, y: 10, width: 40, height: 20 }],
    [textNode, { x: 12, y: 12, width: 20, height: 16 }],
  ]);
  const styles = new Map([
    [root, { bgColor: [1, 0, 0, 1], radius: 4 }],
    [child, { bgColor: [0, 0, 1, 1], color: [1, 1, 0, 1] }],
  ]);
  const plan = buildRenderPlan({
    root,
    styleOf: (node) => styles.get(node) || null,
    layoutOf: (node) => boxes.get(node) || null,
    resourceMap: new Map(),
    sideTables: null,
    viewport: { width: 100, height: 80, dpr: 1 },
    gradTableBuilder: createGradientTableBuilder(),
  });
  assert.ok(Array.isArray(plan.items), 'oracle buildRenderPlan returns items');
  assert.ok(plan.items.length >= 2, 'oracle plan has box items');
  assert.equal(plan.viewport.width, 100);
});

test('M482: runtime deps.renderPlanMode defaults to kernel and rejects the retired js mode typed', () => {
  const baseDeps = () => ({
    styleResolver: { styleOf: () => null },
    layoutEngine: { layoutTree: () => ({ nodes: new Map() }) },
    viewport: VP,
    now: () => 0,
  });

  for (const value of ['js', 'wasm', 'JS', '', 1, 0, true, false, {}, []]) {
    assert.throws(
      () => createAirRuntime({ ...baseDeps(), renderPlanMode: value }),
      (err) => {
        assert.ok(err instanceof RuntimeRenderPlanKernelError, `renderPlanMode=${String(value)} throws typed error`);
        assert.equal(err.name, 'RenderPlanKernelError');
        assert.equal(err.code, RUNTIME_KERNEL_ERROR_CODES.INVALID_OPTIONS);
        assert.equal(err.key, 'renderPlanMode');
        assert.match(err.message, /must be 'kernel'/);
        assert.match(err.message, /JS render-plan planner is retired/);
        return true;
      },
      `renderPlanMode=${String(value)} fails closed`,
    );
  }

  for (const value of [undefined, null]) {
    const deps = baseDeps();
    if (value !== undefined) deps.renderPlanMode = value;
    const runtime = createAirRuntime(deps);
    assert.equal(runtime.renderPlanMode, 'kernel', 'default mode is kernel');
    runtime.stop();
  }

  const explicitKernel = createAirRuntime({ ...baseDeps(), renderPlanMode: 'kernel' });
  assert.equal(explicitKernel.renderPlanMode, 'kernel');
  explicitKernel.stop();
});

test('M482: kernel default path fails closed without a core and builds through the adapter with one', () => {
  const noCore = makeRig();
  assert.equal(noCore.runtime.renderPlanMode, 'kernel');
  assert.equal(noCore.runtime.renderPlanCore, null);
  const noCoreFrame = noCore.runtime.renderFrame(1000);
  assert.equal(noCoreFrame.rendered, false, 'kernel default without a core fails closed');
  assert.equal(noCoreFrame.code, RUNTIME_KERNEL_ERROR_CODES.KERNEL_UNAVAILABLE);
  assert.equal(noCore.runtime.getStats().kernelPlanBuilds, 0);
  assert.equal(noCore.runtime.getStats().kernelFallbacks, 0);
  noCore.runtime.stop();

  const coreRig = makeRig({ deps: { renderPlanCore: { exports: V3_CORE.exports, memory: V3_CORE.memory } } });
  assert.equal(coreRig.runtime.renderPlanMode, 'kernel');
  assert.equal(isRenderPlanCoreAdapter(coreRig.runtime.renderPlanCore), true);
  const frame = coreRig.runtime.renderFrame(1000);
  assert.equal(frame.rendered, true, 'kernel path renders with a core adapter');
  const stats = coreRig.runtime.getStats();
  assert.equal(stats.renderPlan.mode, 'kernel');
  assert.equal(stats.kernelPlanBuilds, 1);
  assert.equal(stats.kernelFallbacks, 0);
  coreRig.runtime.stop();

  // A disposed adapter fails the next build closed instead of falling back.
  const adapter = createRenderPlanCoreAdapter({ exports: V3_CORE.exports, memory: V3_CORE.memory });
  const disposeRig = makeRig({ deps: { renderPlanCore: adapter } });
  assert.equal(disposeRig.runtime.renderFrame(1000).rendered, true);
  adapter.dispose();
  disposeRig.runtime.handleDirty({ node: disposeRig.card });
  const disposedFrame = disposeRig.runtime.renderFrame(1016);
  assert.equal(disposedFrame.rendered, false, 'disposed adapter fails closed');
  assert.equal(disposedFrame.code, 'DISPOSED');
  disposeRig.runtime.stop();
});
