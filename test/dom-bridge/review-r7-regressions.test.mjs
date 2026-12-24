import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createLazyNodeFactory } from '../../src/dom-bridge/attach-subtree.mjs';
import { makeInnerHTMLInterceptor } from '../../src/dom-bridge/innerhtml-bridge.mjs';
import { removeAttributeGuarded } from '../../src/dom-bridge/value-guards.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

function resolveMainRoot() {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: TEST_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return path.dirname(commonDir);
  } catch {
    return null;
  }
}

function resolveTyporaRoot() {
  if (process.env.AUDIT_TYPORA_ROOT && fs.existsSync(path.join(process.env.AUDIT_TYPORA_ROOT, 'compat/src/ui/tree.js'))) {
    return process.env.AUDIT_TYPORA_ROOT;
  }
  const mainRoot = resolveMainRoot();
  if (mainRoot) {
    const candidate = path.join(mainRoot, 'typora-wt-audit');
    if (fs.existsSync(path.join(candidate, 'compat/src/ui/tree.js')) && fs.existsSync(path.join(candidate, 'package.json'))) {
      return candidate;
    }
  }
  return null;
}

function rewriteRelativeImports(source, baseDir) {
  return source.replace(/from\s+['"](\.[^'"]+)['"]/g, (_, spec) =>
    'from ' + JSON.stringify(pathToFileURL(path.resolve(baseDir, spec)).href));
}

let harnessPromise = null;
async function loadHarness() {
  const typoraRoot = resolveTyporaRoot();
  if (!typoraRoot) return null;
  const reconcileDir = fs.existsSync(path.join(TEST_DIR, '..', '..', 'src', 'reconcile', 'reconcile.mjs'))
    ? path.resolve(TEST_DIR, '..', '..', 'src', 'reconcile')
    : (() => {
      const m = resolveMainRoot();
      return m ? path.join(m, 'audit', 'src', 'reconcile') : null;
    })();
  if (!reconcileDir || !fs.existsSync(path.join(reconcileDir, 'reconcile.mjs'))) return null;

  if (harnessPromise) return harnessPromise;
  harnessPromise = (async () => {
    // Export REAL internal pushTreeMutation AND REAL TREE_MUTATION_SUSPEND counter wrappers
    // directly from tree.js so suspend genuinely triggers tree.js:92 pushTreeMutation early-return.
    const treeFile = path.join(typoraRoot, 'compat/src/ui/tree.js');
    let treeSrc = rewriteRelativeImports(fs.readFileSync(treeFile, 'utf8'), path.dirname(treeFile));
    treeSrc += [
      '',
      'export { pushTreeMutation as __pushTreeMutation };',
      'export function __incSuspend() { TREE_MUTATION_SUSPEND += 1; }',
      'export function __decSuspend() { TREE_MUTATION_SUSPEND -= 1; }',
      'export function __suspendDepth() { return TREE_MUTATION_SUSPEND; }',
      '',
    ].join('\n');
    const treeMod = await import('data:text/javascript;base64,' + Buffer.from(treeSrc, 'utf8').toString('base64'));

    const rustFile = path.join(typoraRoot, 'src/layout/rust-backend.js');
    let rustSrc = rewriteRelativeImports(fs.readFileSync(rustFile, 'utf8'), path.dirname(rustFile));
    const rustMod = await import('data:text/javascript;base64,' + Buffer.from(rustSrc, 'utf8').toString('base64'));

    const recMod = await import(pathToFileURL(path.join(reconcileDir, 'reconcile.mjs')).href);
    const skelMod = await import(pathToFileURL(path.join(reconcileDir, 'skeleton.mjs')).href);
    return { treeMod, createRustBackend: rustMod.createRustBackend, planReconcile: recMod.planReconcile, parseTemplate: skelMod.parseTemplate };
  })();
  return harnessPromise;
}

function makeKernel() {
  const entries = new Map();
  return {
    kernelV2Available: true,
    entries,
    layout(req) {
      entries.clear();
      for (const n of req.nodes || []) entries.set(n.path, { key: n.path, tag: n.tag, text: n.text || '', style: { ...(n.style || {}) } });
      return { version: 1, nodes: (req.nodes || []).map((n) => ({ path: n.path, rect: { x: 0, y: 0, w: 50, h: 10 }, content: { x: 0, y: 0, w: 50, h: 10 } })) };
    },
    layoutDelta(req) {
      if (req.reset) entries.clear();
      for (const k of req.remove || []) entries.delete(k);
      for (const u of req.upsert || []) entries.set(u.path, { key: u.path, tag: u.tag, text: u.text || '', style: { ...(u.style || {}) } });
      return {
        version: 2,
        nodes: (req.upsert || []).map((u) => ({ path: u.path, rect: { x: 0, y: 0, w: 50, h: 10 }, content: { x: 0, y: 0, w: 50, h: 10 } })),
        removed: req.remove || [],
      };
    },
  };
}

function findDivWithWidth(kernel) {
  const list = Array.from(kernel.entries.values()).filter((e) => String(e.tag).toLowerCase() === 'div');
  return list.find((e) => e.style && e.style.width !== undefined) || list[0] || null;
}

function findByClass(node, cls) {
  if (!node) return null;
  if (node._classes && node._classes.has(cls)) return node;
  for (const c of node._children || []) { const r = findByClass(c, cls); if (r) return r; }
  return null;
}

function setupKernelBackend(treeMod, createRustBackend) {
  treeMod.TreeMutationObserver.reset();
  const root = new treeMod.UINode('div');
  root._computed = { display: 'block' };
  const host = new treeMod.UINode('section');
  root.appendChild(host);

  const kernel = makeKernel();
  const backend = createRustBackend({
    kernel,
    treeObserver: treeMod.TreeMutationObserver,
    styleOf: treeMod.layoutStyleOf,
    measure: () => 10,
  });
  backend.mount(root);
  backend.compute({ width: 400, height: 800, dpr: 1 });
  return { root, host, kernel, backend };
}

test('R7 P1-1: REAL TREE_MUTATION_SUSPEND wrapper on adapter.suspend — inline style width 100->250 and class narrow->wide update kernel + emit style records outside suspend', async (t) => {
  const h = await loadHarness();
  if (!h) return t.skip('typora baseline not available');
  const { treeMod, createRustBackend, planReconcile, parseTemplate } = h;
  const { UINode, Style, ClassList, TreeMutationObserver, layoutStyleOf } = treeMod;

  // 1) Inline style width:${w}px 100 -> 250 with REAL TREE_MUTATION_SUSPEND counter adapter.suspend
  {
    treeMod.setActiveRules([]);
    const tpl = parseTemplate({ key: 'r7-inline', html: '<article><div class="bar" style="width:${w}px;height:10px"></div></article>' });
    const { root, host, kernel, backend } = setupKernelBackend(treeMod, createRustBackend);
    const factory = createLazyNodeFactory(UINode, { Style, ClassList });

    let suspendObservedInsideDoApply = 0;
    const adapter = {
      UINodeClass: UINode,
      nodeFactory: factory,
      pushTreeMutation: treeMod.__pushTreeMutation,
      suspend(fn) {
        treeMod.__incSuspend(); // REAL TREE_MUTATION_SUSPEND += 1
        try {
          return fn();
        } finally {
          treeMod.__decSuspend(); // restore to 0
        }
      },
    };
    const origSuspend = adapter.suspend;
    adapter.suspend = (fn) => origSuspend(() => {
      // Prove that pushTreeMutation inside suspend IS swallowed by tree.js:92:
      const beforeCount = TreeMutationObserver.pendingCount ? TreeMutationObserver.pendingCount() : -1;
      treeMod.__pushTreeMutation('style', host, { node: host, scope: 'self' });
      const afterCount = TreeMutationObserver.pendingCount ? TreeMutationObserver.pendingCount() : -1;
      if (treeMod.__suspendDepth() > 0) suspendObservedInsideDoApply += 1;
      assert.equal(beforeCount, afterCount, 'tree.js:92 genuinely swallows pushTreeMutation while TREE_MUTATION_SUSPEND > 0');
      return fn();
    });
    const bridge = makeInnerHTMLInterceptor({
      templateRegistry: new Map([[tpl.templateKey, tpl]]),
      reconcileFn: planReconcile,
      contextFingerprintOf: () => 'ctx',
      adapter,
    });

    assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { w: 100 } }).handled, true);
    backend.compute({ width: 400, height: 800, dpr: 1 });
    const bar = findByClass(host, 'bar');
    assert.ok(bar);
    assert.equal(String(layoutStyleOf(bar).width), '100px');
    assert.equal(parseFloat(findDivWithWidth(kernel).style.width), 100);

    TreeMutationObserver.takeInvalidations(root);
    bar.dirty.layout = false;

    const r2 = bridge(host, { skeleton: tpl.templateKey, slotData: { w: 250 } });
    assert.equal(r2.handled, true);
    assert.equal(treeMod.__suspendDepth(), 0, 'real TREE_MUTATION_SUSPEND counter restored to 0 after write');
    assert.ok(suspendObservedInsideDoApply > 0, 'reconcile/applier indeed ran while TREE_MUTATION_SUSPEND > 0');

    // Records pushed by commitReconcileOutcome must have entered TREE_MUTATION_RECORDS (non-zero style records).
    const records = TreeMutationObserver.peekInvalidations(root);
    const styleRecs = records.filter((r) => r.kind === 'style' && r.node === bar);
    assert.ok(styleRecs.length >= 1, `kind:style records for bar must be non-zero after suspend (got ${records.length} total records: ${JSON.stringify(records.map(r => r.kind))})`);

    assert.equal(bar.style._values.width, '250px');
    assert.equal(String(layoutStyleOf(bar).width), '250px', 'DOM layoutStyleOf width = 250px');

    backend.compute({ width: 400, height: 800, dpr: 1 });
    assert.equal(parseFloat(findDivWithWidth(kernel).style.width), 250, `kernel entry width updated to 250 under real suspend (got ${findDivWithWidth(kernel).style.width})`);
  }

  // 2) class narrow -> wide with REAL TREE_MUTATION_SUSPEND adapter.suspend
  {
    treeMod.setActiveRules([
      { selector: '.narrow', style: { width: '40px' } },
      { selector: '.wide', style: { width: '300px' } },
    ]);
    const tpl = parseTemplate({ key: 'r7-class', html: '<article><div class="${cls}">x</div></article>' });
    const { root, host, kernel, backend } = setupKernelBackend(treeMod, createRustBackend);
    const factory = createLazyNodeFactory(UINode, { Style, ClassList });

    const adapter = {
      UINodeClass: UINode,
      nodeFactory: factory,
      pushTreeMutation: treeMod.__pushTreeMutation,
      suspend(fn) {
        treeMod.__incSuspend();
        try { return fn(); } finally { treeMod.__decSuspend(); }
      },
    };
    const bridge = makeInnerHTMLInterceptor({
      templateRegistry: new Map([[tpl.templateKey, tpl]]),
      reconcileFn: planReconcile,
      contextFingerprintOf: () => 'ctx',
      adapter,
    });

    bridge(host, { skeleton: tpl.templateKey, slotData: { cls: 'narrow' } });
    backend.compute({ width: 400, height: 800, dpr: 1 });
    const bar = host._children[0]._children[0]; // section -> article -> div
    const barDiv = findByClass(host, 'narrow');
    assert.ok(barDiv);
    assert.equal(parseFloat(findDivWithWidth(kernel).style.width), 40);

    TreeMutationObserver.takeInvalidations(root);
    barDiv.dirty.layout = false;

    assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { cls: 'wide' } }).handled, true);
    assert.equal(treeMod.__suspendDepth(), 0);

    const records = TreeMutationObserver.peekInvalidations(root);
    assert.ok(records.some((r) => r.kind === 'style'), 'kind:style records present in real TreeMutationObserver after real suspend');

    assert.equal(String(layoutStyleOf(barDiv).width), '300px');
    backend.compute({ width: 400, height: 800, dpr: 1 });
    assert.equal(parseFloat(findDivWithWidth(kernel).style.width), 300, `kernel width updated to 300 for class under real suspend (got ${findDivWithWidth(kernel).style.width})`);
    treeMod.setActiveRules([]);
  }
});

test('R7 control: adapter WITHOUT suspend continues to pass inline width and class updates to kernel', async (t) => {
  const h = await loadHarness();
  if (!h) return t.skip('typora baseline not available');
  const { treeMod, createRustBackend, planReconcile, parseTemplate } = h;
  const { UINode, Style, ClassList, layoutStyleOf } = treeMod;

  treeMod.setActiveRules([]);
  const tpl = parseTemplate({ key: 'r7-no-susp', html: '<div class="bar" style="width:${w}px"></div>' });
  const { host, kernel, backend } = setupKernelBackend(treeMod, createRustBackend);

  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: new Map([[tpl.templateKey, tpl]]),
    reconcileFn: planReconcile,
    contextFingerprintOf: () => 'ctx',
    adapter: {
      UINodeClass: UINode,
      nodeFactory: createLazyNodeFactory(UINode, { Style, ClassList }),
      pushTreeMutation: treeMod.__pushTreeMutation,
      // NO suspend hook!
    },
  });

  bridge(host, { skeleton: tpl.templateKey, slotData: { w: 100 } });
  backend.compute({ width: 400, height: 800, dpr: 1 });
  assert.equal(parseFloat(findDivWithWidth(kernel).style.width), 100);

  bridge(host, { skeleton: tpl.templateKey, slotData: { w: 250 } });
  assert.equal(String(layoutStyleOf(findByClass(host, 'bar')).width), '250px');
  backend.compute({ width: 400, height: 800, dpr: 1 });
  assert.equal(parseFloat(findDivWithWidth(kernel).style.width), 250);
});

test('R7 P1-2: removeAttributeGuarded(el, "style") when only style._values has entries (no attrs.style) clears _values and reverts layoutStyleOf', async (t) => {
  const h = await loadHarness();
  if (!h) return t.skip('typora baseline not available');
  const { treeMod } = h;
  const { UINode, layoutStyleOf, setActiveRules } = treeMod;

  setActiveRules([{ selector: '.card', style: { width: '80px' } }]);

  const el = new UINode('div');
  el._classes = new Set(['card']);
  el.style.width = '50px'; // writes _values only via native setter (attrs.style is undefined!)
  assert.equal(el.attrs.style, undefined);
  assert.equal(el.style._values.width, '50px');
  assert.equal(String(layoutStyleOf(el).width), '50px');

  const res = removeAttributeGuarded(el, 'style');
  assert.equal(res.changed, true, 'removeAttributeGuarded("style") detects non-empty style._values even when attrs.style is missing');
  assert.notEqual(res.dirty, 'none');
  assert.equal(Object.keys(el.style._values).length, 0, 'el.style._values fully cleared');
  assert.equal(el.attrs.style, undefined);
  assert.equal(String(layoutStyleOf(el).width), '80px', 'layoutStyleOf falls back to CSS rule width (80px) after inline style removed');
  assert.notEqual(String(layoutStyleOf(el).width), '50px');

  setActiveRules([]);
});

test('R7 P1-2 bridge path: planner updateAttr removed:true for style removes inline style and updates createRustBackend kernel', async (t) => {
  const h = await loadHarness();
  if (!h) return t.skip('typora baseline not available');
  const { treeMod, createRustBackend, planReconcile, parseTemplate } = h;
  const { UINode, Style, ClassList, layoutStyleOf } = treeMod;

  treeMod.setActiveRules([{ selector: '.bar', style: { width: '70px' } }]);
  const tpl = parseTemplate({ key: 'r7-remove-style', html: '<div class="bar" style="width:${w}px">hello</div>' });
  const { root, host, kernel, backend } = setupKernelBackend(treeMod, createRustBackend);

  // Custom reconcileFn that removes the inline style attribute via updateAttr removed:true after first mount.
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: new Map([[tpl.templateKey, tpl]]),
    reconcileFn: (oldTree, t, slotData) => {
      if (slotData.removeInline) {
        // Reconcile against normal template then replace updateStyle/insert with explicit updateAttr removed:'style'
        const oldNodes = Array.isArray(oldTree) ? oldTree : (oldTree && Array.isArray(oldTree.children) ? oldTree.children : []);
        // Find first existing real node carrying inline width:
        const targetReal = findByClass(slotData._hostRef || host, 'bar') || oldNodes[0];
        return {
          fullReplace: false,
          ops: [{ op: 'updateAttr', node: targetReal, name: 'style', removed: true, value: null }],
          tree: { type: 'root', children: [] },
        };
      }
      return planReconcile(oldTree, t, slotData, { allowIneligible: true });
    },
    contextFingerprintOf: () => 'ctx',
    adapter: {
      UINodeClass: UINode,
      nodeFactory: createLazyNodeFactory(UINode, { Style, ClassList }),
      pushTreeMutation: treeMod.__pushTreeMutation,
    },
  });

  assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { w: 140 } }).handled, true);
  backend.compute({ width: 400, height: 800, dpr: 1 });
  const bar = findByClass(host, 'bar');
  assert.equal(bar.style._values.width, '140px');
  assert.equal(parseFloat(findDivWithWidth(kernel).style.width), 140);

  const r2 = bridge(host, { skeleton: tpl.templateKey, slotData: { removeInline: true, w: 140, _hostRef: host } }, undefined, { reconcileInputMode: 'nodes' });
  assert.equal(r2.handled, true);
  assert.equal(Object.keys(bar.style._values).length, 0, 'inline style _values cleared by bridge updateAttr removed:true');
  assert.equal(String(layoutStyleOf(bar).width), '70px', 'layoutStyleOf falls back to .bar rule 70px');

  backend.compute({ width: 400, height: 800, dpr: 1 });
  assert.equal(parseFloat(findDivWithWidth(kernel).style.width), 70, `kernel width updated to CSS fallback 70 (got ${findDivWithWidth(kernel).style.width})`);
  treeMod.setActiveRules([]);
});
