// M1049: buildHostSampledAnimationForFrame / collectHostSampledVisits per-frame
// allocation-cut equivalence against a pinned git baseline runtime module.
//
// Both module instances load through a node:module loader hook that redirects
// ONLY their own `./host-animation-sampler.mjs` and `./render-plan-core.mjs`
// imports to spy wrappers, so a mock sampler captures every `sampleInput`
// verbatim without touching production exports or runtime deps.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_RECORD_V2_STRIDE_WORDS } from '../../src/air-contracts/style-record-v2.mjs';
import {
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = path.resolve(HERE, '..', '..');
const MODULE_REL = 'src/air-runtime/runtime.mjs';
const BASELINE_SHA = 'd5cdd9610067f89296de41a19c8292cc3259489e';
const REAL_RUNTIME_URL = pathToFileURL(path.join(WORKTREE_ROOT, MODULE_REL)).href;
const REAL_SAMPLER_URL = pathToFileURL(path.join(WORKTREE_ROOT, 'src/air-runtime/host-animation-sampler.mjs')).href;
const REAL_CORE_URL = pathToFileURL(path.join(WORKTREE_ROOT, 'src/air-runtime/render-plan-core.mjs')).href;

const SPY_GLOBAL = '__m1049HostAnimFrameSpy';
const OUT_DIR = path.join(WORKTREE_ROOT, 'out', `m1049-host-anim-opt-${process.pid}`);

function buildHookAndSpyFiles() {
  mkdirSync(OUT_DIR, { recursive: true });
  const mockSamplerPath = path.join(OUT_DIR, 'mock-sampler.mjs');
  const mockCorePath = path.join(OUT_DIR, 'mock-core.mjs');
  const hookPath = path.join(OUT_DIR, 'hooks.mjs');
  const baselinePath = path.join(OUT_DIR, 'baseline-runtime.mjs');
  const baselineRuntimeUrl = pathToFileURL(baselinePath).href;

  writeFileSync(mockSamplerPath, `
export function createHostAnimationSampler(opts) {
  return {
    sample(input) { return globalThis[${JSON.stringify(SPY_GLOBAL)}].onSample(input); },
    dispose() { globalThis[${JSON.stringify(SPY_GLOBAL)}].disposeCalls += 1; return true; },
  };
}
export default createHostAnimationSampler;
`, 'utf8');

  writeFileSync(mockCorePath, `
import * as real from ${JSON.stringify(REAL_CORE_URL + '?m1049-real-core')};
export const AIR_PLAN_ANIMATION_META = real.AIR_PLAN_ANIMATION_META;
export const AIR_PLAN_TRANSITION_META = real.AIR_PLAN_TRANSITION_META;
export const ITEM_INSTANCE_RANGE_STRIDE_U32 = real.ITEM_INSTANCE_RANGE_STRIDE_U32;
export const KERNEL_EXPANDED_INSTANCE_STREAM = real.KERNEL_EXPANDED_INSTANCE_STREAM;
export const RENDER_PLAN_CORE_ERROR = real.RENDER_PLAN_CORE_ERROR;
export const RenderPlanCoreError = real.RenderPlanCoreError;
export function isRenderPlanCoreAdapter(value) {
  if (value && value.__m1049FakeAdapter === true) return true;
  return real.isRenderPlanCoreAdapter(value);
}
export function createRenderPlanCoreAdapter(coreInput) {
  if (coreInput && coreInput.__m1049FakeAdapter === true) return coreInput;
  const unwrapped = coreInput && coreInput.unifiedCore ? coreInput.unifiedCore : coreInput;
  if (unwrapped && unwrapped.exports && unwrapped.exports.__m1049FakeAdapterRef) {
    return unwrapped.exports.__m1049FakeAdapterRef;
  }
  return real.createRenderPlanCoreAdapter(coreInput);
}
`, 'utf8');

  writeFileSync(hookPath, `
const REAL_SAMPLER = ${JSON.stringify(REAL_SAMPLER_URL)};
const REAL_CORE = ${JSON.stringify(REAL_CORE_URL)};
const MOCK_SAMPLER = ${JSON.stringify(pathToFileURL(mockSamplerPath).href)};
const MOCK_CORE = ${JSON.stringify(pathToFileURL(mockCorePath).href)};
export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  if (resolved.url === REAL_SAMPLER) return { ...resolved, url: MOCK_SAMPLER };
  if (resolved.url === REAL_CORE) return { ...resolved, url: MOCK_CORE };
  return resolved;
}
`, 'utf8');

  const baselineSource = execFileSync('git', ['show', `${BASELINE_SHA}:${MODULE_REL}`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const moduleDir = path.dirname(path.join(WORKTREE_ROOT, MODULE_REL));
  const rewritten = baselineSource.replace(
    /(from\s+['"])(\.{1,2}\/[^'"]+)(['"])/g,
    (_m, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(moduleDir, spec)).href}${post}`,
  );
  assert.notEqual(rewritten, baselineSource, 'baseline relative imports rewritten to absolute worktree URLs');
  writeFileSync(baselinePath, rewritten, 'utf8');
  return baselineRuntimeUrl;
}

const baselineRuntimeUrl = buildHookAndSpyFiles();
register(pathToFileURL(path.join(OUT_DIR, 'hooks.mjs')).href);

let baselineRuntimeModule;
let branchRuntimeModule;
try {
  baselineRuntimeModule = await import(baselineRuntimeUrl);
  branchRuntimeModule = await import(REAL_RUNTIME_URL);
} finally {
  rmSync(OUT_DIR, { recursive: true, force: true });
}

const CORE_WASM = new Uint8Array(
  readFileSync(path.join(WORKTREE_ROOT, 'crates/audit-core/dist/audit_core.wasm')),
);
function instantiateCore() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  return { exports: exportsObj, memory: instance.exports.memory };
}
const REAL_VALUE_CORE_ADAPTER = createValueCoreAdapter(instantiateCore());

let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(REAL_VALUE_CORE_ADAPTER);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
  rmSync(OUT_DIR, { recursive: true, force: true });
});

function makeRow(seed, displayNone = false) {
  const row = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  row[STYLE_V2_WORD.SCHEMA_REV] = 3;
  row[STYLE_V2_WORD.DISPLAY] = displayNone ? 0 : (seed % 3) + 1;
  row[8] = (seed * 2654435761) >>> 0;
  return row;
}

function el(nodeId, tag, children = [], extra = {}) {
  const node = {
    nodeType: 1,
    nodeId,
    tagName: tag,
    childNodes: children,
    parentNode: null,
    style: {},
    attributes: {},
    ...extra,
  };
  for (const child of node.childNodes) {
    if (child && typeof child === 'object') child.parentNode = node;
  }
  return node;
}

function textNode(nodeId, text = 'hello') {
  return { nodeType: 3, nodeId, tagName: '#TEXT', textContent: text, data: text, childNodes: [], parentNode: null };
}

function buildTreeVariant(variant) {
  const rows = new Map();
  const styles = new Map();
  let nextId = 100;
  const rowStyle = (node, seed, displayNone = false, plain = false) => {
    const row = makeRow(seed, displayNone);
    rows.set(node, row);
    if (plain) styles.set(node, { display: displayNone ? 'none' : 'block', animation: seed % 2 === 0 ? 'spin 1s linear infinite' : 'fade 600ms ease paused' });
    else styles.set(node, row);
  };

  let root;
  if (variant === 0) {
    const a = el(nextId++, 'DIV');
    const b = el(nextId++, 'SECTION');
    const c = el(nextId++, 'SPAN');
    root = el(1, 'MAIN', [a, textNode(nextId++), b, c]);
    rowStyle(root, 1);
    rowStyle(a, 2);
    rowStyle(b, 3);
    rowStyle(c, 4);
  } else if (variant === 1) {
    const hidden = el(nextId++, 'DIV', [el(nextId++, 'P'), el(nextId++, 'P')], { style: { display: 'none' } });
    const visible = el(nextId++, 'DIV', [textNode(nextId++, 'txt'), el(nextId++, 'I')]);
    const noRow = el(nextId++, 'DIV', [el(nextId++, 'B')]);
    root = el(1, 'DIV', [hidden, visible, noRow]);
    rowStyle(root, 5, false, true);
    rowStyle(hidden, 6, true, true);
    rowStyle(visible, 7, false, true);
    rowStyle(visible.childNodes[1], 8, false, true);
  } else if (variant === 2) {
    const useChildrenAlias = [el(nextId++, 'EM'), el(nextId++, 'STRONG')];
    const aliasParent = { nodeType: 1, nodeId: nextId++, tagName: 'DIV', children: useChildrenAlias, childNodes: null, parentNode: null, style: {} };
    for (const child of useChildrenAlias) child.parentNode = aliasParent;
    root = el(1, 'DIV', [aliasParent, { tagName: '#TEXT_NODE', nodeType: 1, textContent: 'x', childNodes: [] }]);
    rowStyle(aliasParent, 9);
    rowStyle(useChildrenAlias[0], 10);
    rowStyle(useChildrenAlias[1], 11);
  } else {
    const leaf1 = el(nextId++, 'ARTICLE');
    const leaf2 = el(nextId++, 'ASIDE');
    const mid = el(nextId++, 'DIV', [leaf1, leaf2]);
    root = el(1, 'BODY', [mid]);
    rowStyle(mid, 12, variant === 4, true);
    rowStyle(leaf1, 13);
    if (variant !== 3) rowStyle(leaf2, 14);
  }

  const allNodes = [];
  const stack = [root];
  while (stack.length > 0) {
    const n = stack.pop();
    if (!n || typeof n !== 'object') continue;
    allNodes.push(n);
    const kids = Array.isArray(n.childNodes) ? n.childNodes : (Array.isArray(n.children) ? n.children : []);
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }
  return { root, rows, styles, allNodes };
}

function buildPseudoInput(mode, tree, rng) {
  const [n0, n1, n2, n3] = tree.allNodes;
  const beforeRow = makeRow(77);
  const afterRow = makeRow(88);
  const desc = (originNode, pseudo, withRow, style) => ({
    originNode,
    pseudo,
    style: style === undefined ? { opacity: 0.5 } : style,
    ...(withRow ? { styleRecordV2: pseudo === '::after' ? afterRow : beforeRow } : {}),
  });
  switch (mode) {
    case 'none':
      return undefined;
    case 'null':
      return null;
    case 'resolver-basic':
      return (node) => {
        if (node === tree.root) return [
          desc(999, '::before', true),
          desc(node, '::before', true, null),
          desc(node, '::after', false),
        ];
        if (node === n1) return [
          { pseudo: 'before', style: { opacity: 1 } },
          { origin: node, pseudoElement: '::after', rawStyle: { opacity: 0.2 }, styleRecordV2: afterRow },
        ];
        if (node === n2) throw new Error('pseudo resolver boom');
        return null;
      };
    case 'resolver-rich':
      return (node) => {
        if (node === tree.root) {
          const map = new Map();
          map.set('::before', [desc(node, '::before', true), desc(n1, '::before', true)]);
          map.set(n2, desc(n2, '::before', true));
          map.set('bad-key', desc(node, '::after', true));
          return map;
        }
        if (node === n1) return new Set([desc(node, '::after', true), desc(node, '::after', false)]);
        if (node === n3 && rng() % 2 === 0) return { '::before': desc(node, '::before', true), '::after': desc(node, '::after', false) };
        if (rng() % 7 === 0) return 42;
        return [];
      };
    case 'container-array':
      return [
        desc(n1, '::after', true),
        desc(tree.root, '::before', true),
        desc(12345, '::before', true),
        desc(n1, '::before', false),
        { origin: n2, pseudoElement: 'before', style: { opacity: 0.8 }, styleRecordV2: beforeRow },
        desc(tree.root, '::after', true),
      ];
    case 'container-map':
      return new Map([
        [tree.root, { pseudo: '::before', style: { opacity: 0.3 }, styleRecordV2: beforeRow }],
        [n1, [desc(n1, '::after', true), desc(n1, '::before', true)]],
        ['::after', desc(tree.root, '::after', true)],
      ]);
    case 'container-single':
      return desc(tree.root, '::before', true, { opacity: 0.9 });
    case 'scalar-pseudo':
      return 42;
    default:
      return undefined;
  }
}

function makeRng(seed) {
  let state = seed >>> 0;
  return (mod = 0x100000000) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % mod;
  };
}

function build100Cases() {
  const rng = makeRng(0x10491049);
  const pseudoModes = [
    'none', 'resolver-basic', 'resolver-rich', 'container-array',
    'container-map', 'container-single', 'scalar-pseudo', 'null',
  ];
  const cases = [];
  for (let i = 0; i < 100; i += 1) {
    cases.push({
      index: i,
      treeVariant: i % 5,
      pseudoMode: pseudoModes[i % pseudoModes.length],
      pseudoGetter: i % 6 === 0,
      hasKeyframes: i % 4 !== 0 ? true : (i % 8 === 0 ? false : true),
      keyframesKind: ['fn', 'map', 'object'][i % 3],
      animationAutoPlay: [undefined, true, false][i % 3],
      hasTransitionRegistry: i % 3 !== 1,
      planTimeNull: i % 5 === 2,
      planTimeMs: 100 + i * 17.5,
      animationStartMs: i % 4 === 0 ? undefined : (i % 4 === 1 ? 10 : 50),
      transitionStartMs: i % 4 === 0 ? undefined : (i % 4 === 1 ? 10 : 50),
      rootFontSize: [undefined, 16, 20][i % 3],
      viewport: { width: 320 + i, height: 200 + (i % 7) * 11, dpr: 1 },
      sideTablesV2Mode: ['undefined', 'object', 'resolve'][i % 3],
      sampleBehavior: [
        'ok',
        'pause-each-ok',
        'pause-throw-swallow',
        'sample-throw-plain',
        'pause-vc-swallow-sample-ok',
        'pause-vc-swallow-sample-throw',
      ][Math.floor(i / 4) % 6],
      frameCount: (i % 3) + 1,
      seed: rng(),
    });
  }
  return cases;
}

function snapshotError(err) {
  if (!err || typeof err !== 'object') return { nonObject: String(err) };
  return {
    name: err.name,
    code: typeof err.code === 'string' ? err.code : undefined,
    message: err.message,
    isValueCoreAdapterError: err instanceof ValueCoreAdapterError,
  };
}

function snapshotValue(value, refIds, depth = 0) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'number' || t === 'boolean' || t === 'string') return value;
  if (t === 'bigint') return String(value);
  if (t === 'function') return { fnRef: refIds.idOf(value) };
  if (ArrayBuffer.isView(value)) return { typed: value.constructor.name, words: Array.from(value) };
  if (Array.isArray(value)) {
    if (depth > 5) return { arrayLen: value.length };
    return value.map((v) => snapshotValue(v, refIds, depth + 1));
  }
  if (t === 'object') {
    if (refIds.has(value)) return { ref: refIds.idOf(value) };
    if (depth > 4) return { objKeys: Object.keys(value) };
    const out = {};
    for (const key of Object.keys(value)) {
      out[key] = snapshotValue(value[key], refIds, depth + 1);
    }
    return out;
  }
  return String(value);
}

function runCasesWithModule(runtimeModule, cases) {
  const allRecords = [];
  const samplerInputs = [];
  const spyState = {
    onSample: null,
    disposeCalls: 0,
  };
  globalThis[SPY_GLOBAL] = spyState;

  for (const spec of cases) {
    const rng = makeRng(spec.seed);
    const tree = buildTreeVariant(spec.treeVariant);
    const pseudoInput = buildPseudoInput(spec.pseudoMode, tree, rng);
    const rows = tree.rows;
    const styles = tree.styles;
    const sideTablesV2Obj = { alpha: [{ row: spec.index }] };
    const sideTablesObj = { markers: [{ v: spec.index }] };

    const refIds = {
      map: new Map(),
      next: 1,
      idOf(obj) {
        if (!this.map.has(obj)) this.map.set(obj, `ref#${this.next++}`);
        return this.map.get(obj);
      },
      has(obj) { return this.map.has(obj); },
    };
    refIds.idOf(tree.root);
    for (const n of tree.allNodes) refIds.idOf(n);
    for (const r of rows.values()) refIds.idOf(r);
    for (const s of styles.values()) refIds.idOf(s);
    refIds.idOf(sideTablesV2Obj);
    refIds.idOf(sideTablesObj);

    let valueCoreMode = 'good';
    const providerFn = () => {
      if (valueCoreMode === 'bad-binding') return {};
      if (valueCoreMode === 'null') return null;
      return REAL_VALUE_CORE_ADAPTER;
    };
    setValueCoreAdapterProvider(providerFn);

    const KEYFRAME_FRAMES = Object.freeze([
      Object.freeze({ offset: 0, declarations: Object.freeze({ opacity: '0' }) }),
      Object.freeze({ offset: 1, declarations: Object.freeze({ opacity: '1' }) }),
    ]);
    let keyframesOf = null;
    if (spec.hasKeyframes) {
      if (spec.keyframesKind === 'fn') {
        keyframesOf = (name) => (String(name).trim().toLowerCase() === 'spin' ? KEYFRAME_FRAMES : null);
      } else if (spec.keyframesKind === 'map') {
        keyframesOf = new Map([['spin', KEYFRAME_FRAMES]]);
      } else {
        keyframesOf = { spin: KEYFRAME_FRAMES };
      }
    }

    const transitionRegistry = spec.hasTransitionRegistry
      ? { advance() { return null; }, step() { return null; } }
      : null;

    const styleResolver = {
      styleOf(node) { return styles.get(node) ?? null; },
      getStyleRecordV2(node, pseudo) {
        if (pseudo !== null && pseudo !== undefined) return makeRow(500 + (pseudo === '::after' ? 2 : 1));
        return rows.get(node) ?? null;
      },
      getStyleRecordV2SideTables() { return sideTablesV2Obj; },
      resolveTree() {
        return {
          styles: null,
          stylesV2: rows,
          sideTables: sideTablesObj,
          ...(spec.sideTablesV2Mode === 'resolve' ? { sideTablesV2: sideTablesV2Obj } : {}),
        };
      },
      resolveDirty() {
        return { styles: null, stylesV2: rows };
      },
    };

    let lastSampleInput = null;
    let lastViewportObj = null;
    let lastKeyframesFn = null;
    let lastSampleCall = null;
    const caseRecord = {
      index: spec.index,
      frames: [],
      specSummary: {
        pseudoMode: spec.pseudoMode,
        hasKeyframes: spec.hasKeyframes,
        animationAutoPlay: spec.animationAutoPlay,
        hasTransitionRegistry: spec.hasTransitionRegistry,
        planTimeNull: spec.planTimeNull,
        sampleBehavior: spec.sampleBehavior,
      },
    };

    spyState.onSample = (input) => {
      samplerInputs.push(input);
      const callRecord = {
        sampleInputProtoIsObjectProto: Object.getPrototypeOf(input) === Object.prototype,
        ownKeys: Reflect.ownKeys(input),
        isSameTopObjectAsPrevFrame: input === lastSampleInput,
        isSameViewportAsPrevFrame: input.viewport === lastViewportObj,
        isSameKeyframesFnAsPrevFrame: input.keyframesOf === lastKeyframesFn && typeof input.keyframesOf === 'function',
        hasOwnAnimationTimeMs: Object.prototype.hasOwnProperty.call(input, 'animationTimeMs'),
        hasOwnTransitionTimeMs: Object.prototype.hasOwnProperty.call(input, 'transitionTimeMs'),
        hasOwnKeyframesOf: Object.prototype.hasOwnProperty.call(input, 'keyframesOf'),
        hasOwnPauseEntryOf: Object.prototype.hasOwnProperty.call(input, 'animationPauseEntryOf'),
        viewportKeys: input.viewport ? Object.keys(input.viewport) : null,
        viewport: input.viewport ? { width: input.viewport.width, height: input.viewport.height } : input.viewport,
        animationTimeMs: input.animationTimeMs,
        transitionTimeMs: input.transitionTimeMs,
        animationStartMs: input.animationStartMs,
        transitionStartMs: input.transitionStartMs,
        transitions: input.transitions,
        rootFontSize: input.rootFontSize,
        tables: snapshotValue(input.tables, refIds),
        visits: input.visits.map((v) => ({
          keys: Object.keys(v),
          node: snapshotValue(v.node, refIds),
          pseudo: v.pseudo,
          styleRecordV2: snapshotValue(v.styleRecordV2, refIds),
          tables: snapshotValue(v.tables, refIds),
          style: snapshotValue(v.style, refIds),
        })),
        keyframesResults: null,
        pauseResults: [],
        sampleOutcome: null,
      };
      lastSampleInput = input;
      lastViewportObj = input.viewport;
      lastKeyframesFn = input.keyframesOf;

      if (typeof input.keyframesOf === 'function') {
        callRecord.keyframesResults = ['spin', 'SPIN', 'fade', 'missing'].map((name) => {
          const res = input.keyframesOf(name);
          return Array.isArray(res) ? res.map((kf) => ({ offset: kf.offset, opacity: kf.declarations.opacity })) : res;
        });
      }

      const invokePause = (label, originNode, pseudo, effectiveStyle) => {
        if (typeof input.animationPauseEntryOf !== 'function') {
          callRecord.pauseResults.push({ label, missing: true });
          return;
        }
        try {
          const ret = input.animationPauseEntryOf(originNode, pseudo, effectiveStyle);
          callRecord.pauseResults.push({ label, ok: true, value: ret === null || ret === undefined ? ret : { recordElapsedMs: ret.recordElapsedMs } });
        } catch (err) {
          callRecord.pauseResults.push({ label, ok: false, error: snapshotError(err) });
        }
      };

      const behavior = spec.sampleBehavior;
      if (behavior === 'ok' || behavior === 'pause-throw-swallow' || behavior === 'sample-throw-plain') {
        for (const v of input.visits.slice(0, 3)) {
          const eff = { animation: 'spin 1s linear infinite', animationPlayState: v.pseudo === '::after' ? 'paused' : 'running' };
          invokePause(`visit-${v.pseudo || 'el'}`, v.node, v.pseudo, eff);
        }
        invokePause('empty-style', tree.root, null, {});
      } else if (behavior === 'pause-each-ok') {
        for (const v of input.visits) {
          invokePause(`visit-${v.pseudo || 'el'}`, v.node, v.pseudo, { animation: 'spin 1000ms linear infinite paused' });
        }
      } else if (behavior === 'pause-vc-swallow-sample-ok' || behavior === 'pause-vc-swallow-sample-throw') {
        valueCoreMode = 'bad-binding';
        invokePause('vc-error-node', tree.allNodes[1] || tree.root, null, { animation: 'spin 1s linear infinite' });
        valueCoreMode = 'good';
        invokePause('after-vc-good-node', tree.root, null, { animation: 'spin 1s linear infinite' });
      }

      if (behavior === 'sample-throw-plain' || behavior === 'pause-vc-swallow-sample-throw') {
        callRecord.sampleOutcome = { threw: 'Error', message: `mock-sample-fail-${spec.index}` };
        lastSampleCall = callRecord;
        throw new Error(`mock-sample-fail-${spec.index}`);
      }
      callRecord.sampleOutcome = { ok: true };
      lastSampleCall = callRecord;
      return {
        active: true,
        rowOf: () => null,
        sideTables: null,
        animationMeta: null,
        transitionMeta: null,
        stats: { inactive: 0, sampledRows: input.visits.length, overridesApplied: 0, metadataAvailable: 1 },
      };
    };

    const fakeAdapter = {
      __m1049FakeAdapter: true,
      disposed: false,
      exports: { __m1049FakeAdapterRef: null },
      memory: {},
      buildPlan(planInput) {
        const plan = { items: [], boxes: [], textRuns: [], glyphs: [], groups: [], images: [], segments: [] };
        const packed = { instanceCount: 0, buffer: new Float32Array(0), strideFloats: 1, gradTable: null };
        return { plan, drawPlan: plan, packed, drawPacked: packed };
      },
    };
    fakeAdapter.exports.__m1049FakeAdapterRef = fakeAdapter;

    const deps = {
      renderPlanCore: fakeAdapter,
      styleResolver,
      layoutEngine: {
        layoutTree: () => ({ layoutOf: (node) => (rows.has(node) ? { x: 0, y: 0, width: 100, height: 40 } : null) }),
      },
      renderer: {
        drawPlan: () => ({ drawCalls: 0, instanceCount: 0 }),
      },
      viewport: spec.viewport,
      now: () => (spec.planTimeNull ? null : 5000),
      rootFontSize: spec.rootFontSize,
      animationStartMs: spec.animationStartMs,
      transitionStartMs: spec.transitionStartMs,
      transitionRegistry: spec.hasTransitionRegistry ? transitionRegistry : undefined,
      animationAutoPlay: spec.animationAutoPlay,
      keyframesOf,
    };
    if (spec.pseudoGetter) {
      Object.defineProperty(deps, 'pseudoElements', {
        enumerable: true,
        configurable: true,
        get() { return pseudoInput; },
      });
    } else {
      deps.pseudoElements = pseudoInput;
    }
    if (spec.sideTablesV2Mode === 'object') {
      deps.sideTablesV2 = sideTablesV2Obj;
      deps.sideTables = sideTablesObj;
    }

    const runtime = runtimeModule.createAirRuntime(deps);
    try {
      const initRes = runtime.init({ root: tree.root });
      caseRecord.initOk = Boolean(initRes && initRes.mounted === true);
      for (let f = 0; f < spec.frameCount; f += 1) {
        if (f > 0) runtime.markRenderOnlyDirty('m1049-test-step');
        valueCoreMode = 'good';
        let returned = null;
        let thrown = null;
        lastSampleCall = null;
        try {
          returned = runtime.renderFrame(spec.planTimeNull ? undefined : spec.planTimeMs + f * 16);
        } catch (err) {
          thrown = err;
        }
        valueCoreMode = 'good';
        const lastCall = lastSampleCall;
        caseRecord.frames[f] = {
          frameIndex: f,
          initResultMounted: initRes.mounted,
          didReachSampler: lastCall !== null,
          returned: returned
            ? {
              rendered: returned.rendered,
              reason: returned.reason || undefined,
              phase: returned.phase || undefined,
              error: returned.error || undefined,
              code: returned.code || undefined,
              instanceCount: returned.instanceCount,
              drawCalls: returned.drawCalls,
            }
            : returned,
          thrown: thrown ? snapshotError(thrown) : null,
          sampleCall: lastCall,
        };
      }
    } finally {
      runtime.stop();
      setValueCoreAdapterProvider(providerFn);
      setValueCoreAdapterProvider(REAL_VALUE_CORE_ADAPTER);
    }
    allRecords.push(caseRecord);
  }
  setValueCoreAdapterProvider(REAL_VALUE_CORE_ADAPTER);
  return { allRecords, samplerInputs, disposeCalls: spyState.disposeCalls };
}


function firstDiff(a, b, pathStr = '$') {
  if (Object.is(a, b)) return null;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return { path: pathStr, a, b };
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) {
    return { path: `${pathStr}.__keys`, a: ka, b: kb };
  }
  for (const k of ka) {
    const d = firstDiff(a[k], b[k], `${pathStr}.${k}`);
    if (d) return d;
  }
  return null;
}

function assertCaseRecordsMatch(branchRecords, baseRecords) {
  const d = firstDiff(branchRecords, baseRecords);
  if (d) throw new Error(`firstDiff ${JSON.stringify(d, null, 2)}`);
}

function inactiveContractSnapshot(contract) {
  if (!contract || typeof contract !== 'object') return contract;
  return {
    frozen: Object.isFrozen(contract),
    keys: Object.keys(contract),
    active: contract.active,
    sideTables: contract.sideTables,
    animationMeta: contract.animationMeta,
    transitionMeta: contract.transitionMeta,
    stats: contract.stats,
    statsFrozen: Object.isFrozen(contract.stats),
    rowOfType: typeof contract.rowOf,
    rowOfReturns: contract.rowOf() === null,
  };
}

test('M1049 module export surface matches pinned baseline exactly', () => {
  assert.deepStrictEqual(
    Object.keys(branchRuntimeModule).sort(),
    Object.keys(baselineRuntimeModule).sort(),
  );
  assert.equal(typeof branchRuntimeModule.createAirRuntime, 'function');
});

test('M1049 100 combinations: sampleInput visits, key order, callbacks and pause closures match baseline', () => {
  const cases = build100Cases();
  const base = runCasesWithModule(baselineRuntimeModule, cases);
  const branch = runCasesWithModule(branchRuntimeModule, cases);

  assert.equal(cases.length, 100);
  assertCaseRecordsMatch(branch.allRecords, base.allRecords);

  let samplerCallTotal = 0;
  let pauseFnSeen = 0;
  let pauseAbsentSeen = 0;
  let undefinedTimeKeysSeen = 0;
  let vcErrorRethrownCount = 0;
  for (let i = 0; i < cases.length; i += 1) {
    for (const frame of base.allRecords[i].frames) {
      if (!frame.sampleCall) continue;
      samplerCallTotal += 1;
      if (frame.sampleCall.hasOwnPauseEntryOf) pauseFnSeen += 1;
      else pauseAbsentSeen += 1;
      if (frame.sampleCall.animationTimeMs === undefined && frame.sampleCall.hasOwnAnimationTimeMs) {
        undefinedTimeKeysSeen += 1;
      }
      if (frame.thrown && frame.thrown.isValueCoreAdapterError) vcErrorRethrownCount += 1;
      assert.deepStrictEqual(branch.allRecords[i].frames, base.allRecords[i].frames, `case ${i} frame ${frame.frameIndex}`);
    }
  }
  assert.ok(samplerCallTotal >= 100, `expected at least 100 sampler calls, got ${samplerCallTotal}`);
  assert.ok(pauseFnSeen > 0 && pauseAbsentSeen > 0, `pause closure presence coverage: present=${pauseFnSeen} absent=${pauseAbsentSeen}`);
  assert.ok(undefinedTimeKeysSeen > 0, 'animationTimeMs undefined own-key preservation covered');
  assert.ok(vcErrorRethrownCount > 0, `value-core error rethrow covered (${vcErrorRethrownCount})`);

  // Cross-frame non-aliasing checks on the branch's captured raw references.
  for (let i = 1; i < branch.samplerInputs.length; i += 1) {
    assert.notStrictEqual(branch.samplerInputs[i], branch.samplerInputs[i - 1], 'sampleInput must be fresh per sample call');
    assert.notStrictEqual(branch.samplerInputs[i].viewport, branch.samplerInputs[i - 1].viewport, 'viewport object must be fresh per sample call');
    assert.deepStrictEqual(branch.samplerInputs[i].viewport, branch.samplerInputs[i].viewport);
  }
});


test('M1049 inactive sampling early-returns the exact shared frozen contract reference without calling sample()', () => {
  const runInactive = (mod) => {
    const captured = [];
    const spyState = {
      disposeCalls: 0,
      onSample() { throw new Error('sampler.sample must not be called when both channels inactive'); },
    };
    globalThis[SPY_GLOBAL] = spyState;
    const rows = new Map();
    const root = el(1, 'DIV', [el(2, 'SPAN')]);
    const r = makeRow(1);
    rows.set(root, r);
    const fakeAdapter = {
      __m1049FakeAdapter: true,
      disposed: false,
      exports: { __m1049FakeAdapterRef: null },
      memory: {},
      buildPlan(planInput) {
        captured.push(planInput.hostSampledAnimation);
        const plan = { items: [], boxes: [], textRuns: [], glyphs: [], groups: [], images: [], segments: [] };
        const packed = { instanceCount: 0, buffer: new Float32Array(0), strideFloats: 1, gradTable: null };
        return { plan, drawPlan: plan, packed, drawPacked: packed };
      },
    };
    fakeAdapter.exports.__m1049FakeAdapterRef = fakeAdapter;
    const rt = mod.createAirRuntime({
      renderPlanCore: fakeAdapter,
      styleResolver: {
        styleOf: () => ({ opacity: 1 }),
        getStyleRecordV2: () => r,
        resolveTree: () => ({ styles: new Map([[root, { opacity: 1 }]]), stylesV2: rows }),
      },
      layoutEngine: { layoutTree: () => ({ layoutOf: () => ({ x: 0, y: 0, width: 10, height: 10 }) }) },
      renderer: { drawPlan: () => ({ drawCalls: 0, instanceCount: 0 }) },
      viewport: { width: 100, height: 50 },
      now: () => null,
    });
    try {
      rt.init({ root });
      for (let f = 0; f < 4; f += 1) {
        rt.invalidateKeyframes();
        rt.renderFrame(f * 10);
      }
    } finally {
      rt.stop();
    }
    assert.equal(captured.length, 4, 'all four frames built a kernel plan');
    return {
      allSameRef: captured.every((c) => c === captured[0]),
      snapshots: captured.map(inactiveContractSnapshot),
      captured,
    };
  };
  const base = runInactive(baselineRuntimeModule);
  const branch = runInactive(branchRuntimeModule);
  assert.equal(base.allSameRef, true);
  assert.equal(branch.allSameRef, true);
  assert.deepStrictEqual(branch.snapshots, base.snapshots);
  assert.equal(branch.snapshots[0].frozen, true);
  assert.equal(branch.snapshots[0].active, false);
});

test('M1049 animationPauseEntryOf closure does not leak pauseEntryValueCoreError across frames', () => {
  const runSeq = (mod) => {
    globalThis[SPY_GLOBAL] = {
      disposeCalls: 0,
      onSample: null,
    };
    let mode = 'inject-vc-error';
    globalThis[SPY_GLOBAL].onSample = (input) => {
      if (typeof input.animationPauseEntryOf !== 'function') return { active: true, rowOf: () => null, stats: {} };
      if (mode === 'inject-vc-error') {
        try {
          input.animationPauseEntryOf(null, null, { animation: 'spin 1s linear' });
        } catch (_e) { /* swallowed like host-animation-sampler */ }
        throw new Error('frame1-sample-error');
      }
      if (mode === 'second-plain-throw') {
        input.animationPauseEntryOf(null, null, { animation: 'spin 1s linear' });
        throw new Error('frame2-plain-sample-error');
      }
      return { active: true, rowOf: () => null, stats: { inactive: 0, sampledRows: 0, overridesApplied: 0, metadataAvailable: 0 } };
    };

    setValueCoreAdapterProvider(REAL_VALUE_CORE_ADAPTER);
    const root = el(1, 'DIV', []);
    const row = makeRow(1);
    const fakeAdapter = {
      __m1049FakeAdapter: true,
      disposed: false,
      exports: { __m1049FakeAdapterRef: null },
      memory: {},
      buildPlan() {
        const plan = { items: [], boxes: [], textRuns: [], glyphs: [], groups: [], images: [], segments: [] };
        const packed = { instanceCount: 0, buffer: new Float32Array(0), strideFloats: 1, gradTable: null };
        return { plan, drawPlan: plan, packed, drawPacked: packed };
      },
    };
    fakeAdapter.exports.__m1049FakeAdapterRef = fakeAdapter;
    const rt = mod.createAirRuntime({
      renderPlanCore: fakeAdapter,
      styleResolver: {
        styleOf: () => ({ animation: 'spin 1s linear' }),
        getStyleRecordV2: () => row,
        resolveTree: () => ({ styles: new Map([[root, { animation: 'spin 1s linear' }]]), stylesV2: new Map([[root, row]]) }),
      },
      layoutEngine: { layoutTree: () => ({ layoutOf: () => ({ x: 0, y: 0, width: 10, height: 10 }) }) },
      renderer: { drawPlan: () => ({ drawCalls: 0, instanceCount: 0 }) },
      keyframesOf: { spin: [{ offset: 0, declarations: { opacity: '0' } }] },
      viewport: { width: 100, height: 50 },
      now: () => 100,
    });
    const out = [];
    try {
      rt.init({ root });
      for (const step of ['inject-vc-error', 'second-plain-throw', 'third-ok']) {
        rt.markRenderOnlyDirty('seq');
        mode = step;
        let result = null;
        let threw = null;
        setValueCoreAdapterProvider(step === 'inject-vc-error' ? { __bad: true } : REAL_VALUE_CORE_ADAPTER);
        if (step === 'inject-vc-error') {
          // Route through real provider returning an invalid binding object so resolveValueCoreAdapter throws ValueCoreAdapterError.
          setValueCoreAdapterProvider(() => ({ notAMemory: true }));
        }
        try {
          result = rt.renderFrame(100);
        } catch (err) {
          threw = err;
        }
        setValueCoreAdapterProvider(REAL_VALUE_CORE_ADAPTER);
        out.push({
          step,
          threw: threw ? snapshotError(threw) : null,
          result: result ? { rendered: result.rendered, error: result.error || null, phase: result.phase || null } : null,
        });
      }
    } finally {
      rt.stop();
      setValueCoreAdapterProvider(REAL_VALUE_CORE_ADAPTER);
    }
    return out;
  };

  const baseSeq = runSeq(baselineRuntimeModule);
  const branchSeq = runSeq(branchRuntimeModule);
  assert.deepStrictEqual(branchSeq, baseSeq);
  assert.equal(branchSeq[0].threw !== null && branchSeq[0].threw.isValueCoreAdapterError, true, 'frame 1 rethrows stashed ValueCoreAdapterError over sample error');
  assert.deepStrictEqual(branchSeq[1].result, { rendered: false, error: 'frame2-plain-sample-error', phase: 'build' }, 'frame 2 surfaces its own sample error instead of frame 1 value-core error');
  assert.equal(branchSeq[2].result && branchSeq[2].result.rendered, true, 'frame 3 recovers cleanly');
});
