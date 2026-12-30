// M181: constraint math changes must stay part of the runtime layout
// fingerprint through the typed `mathLengthDecomps` side channel (resolver
// side entry + declared record field). The legacy hidden `__airMathLengths`
// key is never trusted: a record carrying it fails closed to full layout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DIRTY } from '../../src/air-contracts/index.mjs';
import { createStyleRecord } from '../../src/air-contracts/style-contract.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';

const EMPTY_SIDE_TABLES = { gradients: [], shadows: [], transforms: [], images: [], fontFamilies: [] };

function makeElement(tagName, cls, childNodes = []) {
  const upper = tagName.toUpperCase();
  const node = {
    nodeType: 1,
    nodeName: upper,
    tagName: upper,
    className: cls,
    childNodes,
    getAttribute(name) {
      if (name === 'class') return cls;
      return null;
    },
    hasAttribute(name) {
      return name === 'class' && cls !== '';
    },
  };
  for (const child of childNodes) child.parentNode = node;
  return node;
}

function makeSideEntry(mathLengthDecomps = null) {
  return {
    effective: new Map(),
    mathLengthDecomps,
    flexBasis: null,
    gridStyle: null,
    tableStyle: null,
    marginAuto: null,
    contentInfo: null,
    calcLengths: null,
    counterReset: null,
    counterSet: null,
    counterIncrement: null,
    whiteSpace: null,
    wordBreak: null,
    overflowWrap: null,
  };
}

function createRig() {
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [] };
  const child = { nodeType: 1, nodeId: 2, tagName: 'DIV', childNodes: [] };
  root.childNodes = [child];
  child.parentNode = root;
  const rootRecord = createStyleRecord();
  const childRecord = createStyleRecord();
  const styles = new Map([[root, rootRecord], [child, childRecord]]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 100 }],
    [child, { x: 0, y: 0, width: 100, height: 20 }],
  ]);
  const rootEntry = makeSideEntry(null);
  const childEntry = makeSideEntry({
    maxWidth: { type: 'calc', expression: 'calc(100% - 40px)', px: -40, pct: 100 },
  });
  const log = { resolveTree: 0, resolveDirty: 0, layoutTree: 0 };
  const styleResolver = {
    styleOf: (node) => styles.get(node) || null,
    resolveTree() {
      log.resolveTree += 1;
      return { styles, sideTables: EMPTY_SIDE_TABLES };
    },
    resolveDirty() {
      log.resolveDirty += 1;
      return {
        styles,
        sideTables: EMPTY_SIDE_TABLES,
        recomputedNodes: [child],
        recomputedCount: 1,
      };
    },
    _lookupSideEntry: (node) => (node === child ? childEntry : rootEntry),
    _pseudoRules: [],
    _pseudoCache: new Map(),
  };
  const layoutEngine = {
    layoutTree() {
      log.layoutTree += 1;
      return { nodes: boxes };
    },
  };
  const fontEngine = {
    layoutTree() {},
    layoutText() { return null; },
    measureText() { return { width: 10, height: 16 }; },
  };
  const renderer = {
    beginFrame() {},
    drawPlan() { return { drawCalls: 1, textureUploads: 0, drawMs: 0.1, nonBlankAlphaRatio: 0.5 }; },
    endFrame() {},
  };
  const textureManager = { sync() { return { textureUploads: 0, uploadMs: 0 }; } };
  const composite = { composite() {} };
  let clock = 1000;
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver,
    layoutEngine,
    fontEngine,
    renderer,
    textureManager,
    composite,
    viewport: { width: 400, height: 200, dpr: 1 },
    now: () => { clock += 1; return clock; },
    publishDiagnostics: () => {},
  });
  assert.equal(runtime.init({ root }).mounted, true);
  return { runtime, log, child, rootRecord, childRecord, rootEntry, childEntry };
}

function dirtyChildFrame(rig, timestamp) {
  rig.runtime.handleDirty([{ node: rig.child, mask: DIRTY.STYLE }]);
  const res = rig.runtime.renderFrame(timestamp);
  assert.equal(res.rendered, true, res.error || 'frame rendered');
  return res;
}

test('runtime layout fingerprint tracks the typed math channel on side entries and records', () => {
  const rig = createRig();
  assert.equal(rig.runtime.renderFrame(16).rendered, true);
  assert.equal(rig.log.resolveTree, 1);
  assert.equal(rig.log.layoutTree, 1, 'initial full resolve lays out once');

  // Same typed decomposition: paint-only style dirty skips layout.
  dirtyChildFrame(rig, 32);
  assert.equal(rig.log.resolveDirty, 1);
  assert.equal(rig.log.layoutTree, 1, 'unchanged typed math channel skips layout');

  // Side-entry decomposition change with identical 80-word record: layout runs.
  rig.childEntry.mathLengthDecomps = {
    maxWidth: { type: 'calc', expression: 'calc(100% - 20px)', px: -20, pct: 100 },
  };
  dirtyChildFrame(rig, 48);
  assert.equal(rig.log.resolveDirty, 2);
  assert.equal(rig.log.layoutTree, 2, 'side-entry mathLengthDecomps change forces layout');

  // Record typed field change (side entry reverted): layout runs.
  rig.childEntry.mathLengthDecomps = {
    maxWidth: { type: 'calc', expression: 'calc(100% - 40px)', px: -40, pct: 100 },
  };
  rig.childRecord.mathLengthDecomps = {
    maxWidth: { type: 'min', expression: 'min(540px, 100%)', px: 0, branches: [{ pct: 0, px: 540 }, { pct: 100, px: 0 }] },
  };
  dirtyChildFrame(rig, 64);
  assert.equal(rig.log.resolveDirty, 3);
  assert.equal(rig.log.layoutTree, 3, 'record.mathLengthDecomps change forces layout');

  // Legacy hidden key only: never trusted; fingerprint fails closed to layout.
  rig.childEntry.mathLengthDecomps = null;
  rig.childRecord.mathLengthDecomps = null;
  Object.defineProperty(rig.childRecord, '__airMathLengths', {
    value: { maxWidth: { pct: 100, px: -40 } },
    enumerable: false,
    writable: true,
    configurable: true,
  });
  dirtyChildFrame(rig, 80);
  assert.equal(rig.log.layoutTree, 4, 'legacy __airMathLengths key fails closed to layout');
  dirtyChildFrame(rig, 96);
  assert.equal(rig.log.layoutTree, 5, 'record with the hidden key stays untrusted on every frame');
  delete rig.childRecord.__airMathLengths;

  // Back to a clean record: one recovery layout, then paint-only reuse resumes.
  dirtyChildFrame(rig, 112);
  assert.equal(rig.log.layoutTree, 6, 'removing the hidden key re-fingerprints with one layout');
  dirtyChildFrame(rig, 128);
  assert.equal(rig.log.layoutTree, 6, 'trusted record resumes layout-skipping');
});

test('calc and min constraint variants share one 80-word record but differ on the typed channel', () => {
  const VP = { width: 800, height: 600 };
  const resolveChild = (declaration) => {
    const child = makeElement('div', 'c');
    const root = makeElement('div', 'p', [child]);
    const resolver = new StyleResolver({});
    resolver.setRules([
      {
        selector: '.p',
        declarations: [{ prop: 'width', value: '400px' }],
        media: null,
        order: 0,
      },
      {
        selector: '.c',
        declarations: [{ prop: 'max-width', value: declaration }],
        media: null,
        order: 1,
      },
    ]);
    resolver.resolveTree(root, { viewport: VP });
    return resolver.resolveNode(child, { viewport: VP });
  };

  const recCalc = resolveChild('calc(100% - 40px)');
  const recMin = resolveChild('min(760px, 100%)');
  assert.deepEqual(
    Array.from(recCalc.u32.subarray(0, 80)),
    Array.from(recMin.u32.subarray(0, 80)),
    'both variants fold to the same viewport PX slot (identical 80-word records)',
  );
  assert.equal('__airMathLengths' in recCalc, false);
  assert.equal('__airMathLengths' in recMin, false);
  assert.deepEqual(recCalc.mathLengthDecomps.maxWidth, {
    type: 'calc',
    expression: 'calc(100% - 40px)',
    px: -40,
    pct: 100,
  });
  assert.equal(recMin.mathLengthDecomps.maxWidth.type, 'min');
  assert.deepEqual(recMin.mathLengthDecomps.maxWidth.branches, [{ pct: 0, px: 760 }, { pct: 100, px: 0 }]);
  assert.notDeepEqual(recCalc.mathLengthDecomps, recMin.mathLengthDecomps);
});
