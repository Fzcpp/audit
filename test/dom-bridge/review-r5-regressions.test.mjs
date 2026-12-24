import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createLazyNodeFactory } from '../../src/dom-bridge/attach-subtree.mjs';
import { makeInnerHTMLInterceptor } from '../../src/dom-bridge/innerhtml-bridge.mjs';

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

function resolveReconcileDir() {
  const localDir = path.resolve(TEST_DIR, '..', '..', 'src', 'reconcile');
  if (fs.existsSync(path.join(localDir, 'reconcile.mjs'))) return localDir;
  const mainRoot = resolveMainRoot();
  if (mainRoot) {
    const mainDir = path.join(mainRoot, 'audit', 'src', 'reconcile');
    if (fs.existsSync(path.join(mainDir, 'reconcile.mjs'))) return mainDir;
  }
  return null;
}

function rewriteRelativeImports(source, baseDir) {
  // Rewrite relative static imports so a `data:` URL module resolves to real files on disk
  // (no Node --experimental flags, zero writes to typora directories).
  return source.replace(/from\s+['"](\.[^'"]+)['"]/g, (_, spec) =>
    'from ' + JSON.stringify(pathToFileURL(path.resolve(baseDir, spec)).href));
}

let cachedTyporaHarnessPromise = null;
async function loadRealTyporaHarness() {
  const typoraRoot = resolveTyporaRoot();
  const reconcileDir = resolveReconcileDir();
  if (!typoraRoot || !reconcileDir) return null;
  if (cachedTyporaHarnessPromise) return cachedTyporaHarnessPromise;

  cachedTyporaHarnessPromise = (async () => {
    // Load tree.js ONCE via data: URL exporting private pushTreeMutation too; all nodes and
    // TreeMutationObserver in tests come from THIS SAME module instance so they share one
    // real TREE_MUTATION_RECORDS buffer.
    const treeFile = path.join(typoraRoot, 'compat/src/ui/tree.js');
    const treeDir = path.dirname(treeFile);
    let treeSrc = fs.readFileSync(treeFile, 'utf8');
    treeSrc = rewriteRelativeImports(treeSrc, treeDir);
    treeSrc += '\nexport { pushTreeMutation as __pushTreeMutation };\n';
    const treeMod = await import('data:text/javascript;base64,' + Buffer.from(treeSrc, 'utf8').toString('base64'));

    const rustFile = path.join(typoraRoot, 'src/layout/rust-backend.js');
    const rustDir = path.dirname(rustFile);
    let rustSrc = fs.readFileSync(rustFile, 'utf8');
    rustSrc = rewriteRelativeImports(rustSrc, rustDir);
    const rustMod = await import('data:text/javascript;base64,' + Buffer.from(rustSrc, 'utf8').toString('base64'));

    const recMod = await import(pathToFileURL(path.join(reconcileDir, 'reconcile.mjs')).href);
    const skelMod = await import(pathToFileURL(path.join(reconcileDir, 'skeleton.mjs')).href);

    return {
      treeMod,
      createRustBackend: rustMod.createRustBackend,
      planReconcile: recMod.planReconcile,
      parseTemplate: skelMod.parseTemplate,
    };
  })();
  return cachedTyporaHarnessPromise;
}

function nodeTextOf(entry) {
  // Entries in rust-backend carry text directly (`entry.text`); fallback to inline.text.
  if (entry.text !== undefined && entry.text !== '') return String(entry.text);
  if (entry.text === '') return '';
  if (entry.inline && entry.inline.text !== undefined) return String(entry.inline.text);
  return String(entry.text || '');
}

function makeMockKernel() {
  // In-memory kernel state simulating layoutDelta's persistent session Map.
  const kernelMap = new Map();
  let keySeq = 0;
  let lastDelta = { upsert: [], remove: [] };

  return {
    kernelV2Available: true,
    kernelMap,
    lastDelta: () => lastDelta,
    layout(req) {
      const nodes = req.nodes || [];
      kernelMap.clear();
      const outNodes = [];
      for (const n of nodes) {
        const key = n.path;
        kernelMap.set(key, { key, text: nodeTextOf(n), parent: n.parent, orderIndex: n.orderIndex || 0, tag: n.tag });
        outNodes.push({ path: key, rect: { x: 0, y: 0, w: 20, h: 20 }, content: { x: 0, y: 0, w: 20, h: 20 } });
      }
      lastDelta = { upsert: nodes.slice(), remove: [], full: true };
      return { version: ++keySeq, nodes: outNodes };
    },
    layoutDelta(req) {
      if (req.reset) kernelMap.clear();
      for (const k of req.remove || []) kernelMap.delete(k);
      const upsertList = req.upsert || [];
      for (const u of upsertList) {
        const key = u.path || u.key;
        kernelMap.set(key, {
          key,
          text: nodeTextOf(u),
          parent: u.parent !== undefined ? u.parent : u.parentKey,
          orderIndex: u.orderIndex || 0,
          tag: u.tag,
        });
      }
      lastDelta = { upsert: upsertList.slice(), remove: (req.remove || []).slice(), full: false };
      const outNodes = upsertList.map((u) => ({
        path: u.path || u.key,
        rect: { x: 0, y: 0, w: 20, h: 20 },
        content: { x: 0, y: 0, w: 20, h: 20 },
      }));
      return { version: ++keySeq, nodes: outNodes, removed: req.remove || [] };
    },
  };
}

// ===========================================================================
// Test A: real private pushTreeMutation -> real TREE_MUTATION_RECORDS ->
// TreeMutationObserver.takeInvalidations(root) record targeting checks.
// ===========================================================================

test('R5 Test A: text records target exact inner parent spans and structure/remove records target real inner parent & detached spans', async (t) => {
  const h = await loadRealTyporaHarness();
  if (!h) return t.skip('typo-wt-audit or src/reconcile not available');
  const { treeMod, planReconcile, parseTemplate } = h;
  const { UINode, Style, ClassList, TreeMutationObserver } = treeMod;

  TreeMutationObserver.reset();

  // ① Nested div.card with span.cost + span.name (clean batch capture):
  {
    const tpl = parseTemplate({ key: 'r5-card', html: '<div class="card"><span class="cost">${cost}</span><span class="name">${name}</span></div>' });
    TreeMutationObserver.reset();
    const root2 = new UINode('div');
    const host2 = new UINode('div');
    root2.appendChild(host2);
    const b2 = makeInnerHTMLInterceptor({
      templateRegistry: new Map([[tpl.templateKey, tpl]]),
      reconcileFn: planReconcile,
      contextFingerprintOf: () => 'ctx',
      adapter: { UINodeClass: UINode, nodeFactory: createLazyNodeFactory(UINode, { Style, ClassList }), pushTreeMutation: treeMod.__pushTreeMutation },
    });
    b2(host2, { skeleton: tpl.templateKey, slotData: { cost: 3, name: 'Knight' } });
    TreeMutationObserver.takeInvalidations(root2);
    assert.equal(b2(host2, { skeleton: tpl.templateKey, slotData: { cost: 5, name: 'Mage' } }).handled, true);
    const batch2 = TreeMutationObserver.takeInvalidations(root2);
    const recs2 = batch2.records || batch2;
    const textRecs = recs2.filter((r) => r.kind === 'text');
    assert.ok(textRecs.length >= 2, 'two text records emitted for span.cost and span.name');
    const targetTags = new Set(textRecs.map((r) => String(r.node && r.node.tagName || '').toLowerCase() + '.' + Array.from(r.node._classes || []).join('.')));
    assert.ok([...targetTags].some((s) => s.includes('span') && s.includes('cost')), 'one text record targets span.cost, got ' + JSON.stringify([...targetTags]));
    assert.ok([...targetTags].some((s) => s.includes('span') && s.includes('name')), 'one text record targets span.name');
    for (const r of textRecs) {
      assert.notEqual(r.node, host2, 'text record is NOT sent on outer host element');
      assert.equal(r.scope, 'self');
    }
    assert.equal(recs2.filter((r) => r.kind === 'structure' && r.op === 'rebuild').length, 0, '0 rebuild on pure text change');
  }

  // ② Fragment list reorder and delete
  {
    TreeMutationObserver.reset();
    const tpl = parseTemplate({
      key: 'r5-list-a',
      html: '<div class="wrap">${items}</div>',
      fragments: { items: { itemTemplate: '<span>${label}</span>', key: 'id' } },
    });
    const root = new UINode('div');
    const host = new UINode('div');
    root.appendChild(host);

    const adapter = {
      UINodeClass: UINode,
      nodeFactory: createLazyNodeFactory(UINode, { Style, ClassList }),
      pushTreeMutation: treeMod.__pushTreeMutation,
    };
    const bridge = makeInnerHTMLInterceptor({
      templateRegistry: new Map([[tpl.templateKey, tpl]]),
      reconcileFn: planReconcile,
      contextFingerprintOf: () => 'ctx',
      adapter,
    });

    bridge(host, { skeleton: tpl.templateKey, slotData: { items: [{ id: 1, label: 'one' }, { id: 2, label: 'two' }, { id: 3, label: 'three' }] } });
    TreeMutationObserver.takeInvalidations(root);

    // Reorder [3,2,1]
    assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { items: [{ id: 3, label: 'three' }, { id: 2, label: 'two' }, { id: 1, label: 'one' }] } }).handled, true);
    assert.equal(host.textContent, 'threetwoone');
    const batchOrder = TreeMutationObserver.takeInvalidations(root);
    const recsOrder = batchOrder.records || batchOrder;
    const innerWrap = host._children.find((c) => c.tagName === 'DIV');
    assert.ok(innerWrap);
    const structRecs = recsOrder.filter((r) => r.kind === 'structure');
    assert.ok(structRecs.some((r) => r.parent === innerWrap || r.node === innerWrap), 'structure record targets inner div.wrap (not outer host only): ' + JSON.stringify(structRecs.map(r => ({ parentTag: r.parent && r.parent.tagName, nodeTag: r.node && r.node.tagName }))));

    // Delete down to [3:THREE]
    assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { items: [{ id: 3, label: 'THREE' }] } }).handled, true);
    const batchDel = TreeMutationObserver.takeInvalidations(root);
    const recsDel = batchDel.records || batchDel;
    const removeRecs = recsDel.filter((r) => r.kind === 'structure' && r.op === 'remove');
    assert.ok(removeRecs.length >= 2, 'remove records emitted for removed spans');
    for (const r of removeRecs) {
      assert.ok(r.child, 'remove record has non-null child reference');
      assert.equal(r.child.parentElement, null, 'removed span is detached (parentElement === null)');
      assert.equal(r.parent, innerWrap, 'remove record parent is real inner div.wrap');
      assert.equal(r.child.tagName, 'SPAN', 'removed child is inner SPAN, not outer container');
    }
  }

  TreeMutationObserver.reset();
});

// ===========================================================================
// Test B: REAL createRustBackend + real TreeMutationObserver + mock kernel layoutDelta.
// ===========================================================================

test('R5 Test B: end-to-end real createRustBackend + real TreeMutationObserver + mock kernel updates text, reorder orderIndex, and removes', async (t) => {
  const h = await loadRealTyporaHarness();
  if (!h) return t.skip('typo-wt-audit or src/reconcile not available');
  const { treeMod, createRustBackend, planReconcile, parseTemplate } = h;
  const { UINode, Style, ClassList, TreeMutationObserver } = treeMod;

  // Scenario 1: multi-nested card text update
  {
    TreeMutationObserver.reset();
    const tpl = parseTemplate({ key: 'r5-k-card', html: '<div class="card"><span class="cost">${cost}</span><span class="name">${name}</span></div>' });
    const root = new UINode('div');
    root._computed = { display: 'block' };
    root._ownerDocument = {};
    const host = new UINode('div');
    root.appendChild(host);

    const kernel = makeMockKernel();
    const backend = createRustBackend({
      kernel,
      treeObserver: TreeMutationObserver,
      measure: () => 10,
    });
    backend.mount(root);
    // Initial full pass on empty root so observer session is ready & initialized.
    backend.compute({ width: 400, height: 800, dpr: 1 });

    const bridge = makeInnerHTMLInterceptor({
      templateRegistry: new Map([[tpl.templateKey, tpl]]),
      reconcileFn: planReconcile,
      contextFingerprintOf: () => 'ctx',
      adapter: {
        UINodeClass: UINode,
        nodeFactory: createLazyNodeFactory(UINode, { Style, ClassList }),
        pushTreeMutation: treeMod.__pushTreeMutation,
      },
    });

    assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { cost: 3, name: 'Knight' } }).handled, true);
    // Run backend observer pass to mount card entries into kernelMap.
    backend.compute({ width: 400, height: 800, dpr: 1 });

    const spanEntries = () => Array.from(kernel.kernelMap.values()).filter((e) => e.tag === 'span').map((e) => e.text);
    assert.deepEqual(spanEntries().sort(), ['3', 'Knight'].sort(), `kernel initially holds 3 & Knight (actual=${JSON.stringify(spanEntries())})`);

    // Now pure text update on existing spans:
    assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { cost: 5, name: 'Mage' } }).handled, true);
    assert.equal(host.textContent, '5Mage');
    TreeMutationObserver.pendingCount ? TreeMutationObserver.pendingCount(root) : null;
    backend.compute({ width: 400, height: 800, dpr: 1 });

    const afterTexts = spanEntries().sort();
    assert.deepEqual(afterTexts, ['5', 'Mage'].sort(), `kernel text updated to 5 & Mage (got ${JSON.stringify(afterTexts)})`);
  }

  // Scenario 2: fragment list reorder [3,2,1] and remove to [3:THREE] and add [3,4,5]
  {
    TreeMutationObserver.reset();
    const tpl = parseTemplate({
      key: 'r5-k-list',
      html: '<div class="wrap">${items}</div>',
      fragments: { items: { itemTemplate: '<span>${label}</span>', key: 'id' } },
    });
    const root = new UINode('div');
    root._computed = { display: 'block' };
    const host = new UINode('div');
    root.appendChild(host);

    const kernel = makeMockKernel();
    const backend = createRustBackend({ kernel, treeObserver: TreeMutationObserver, measure: () => 10 });
    backend.mount(root);
    backend.compute({ width: 400, height: 800, dpr: 1 });

    const bridge = makeInnerHTMLInterceptor({
      templateRegistry: new Map([[tpl.templateKey, tpl]]),
      reconcileFn: planReconcile,
      contextFingerprintOf: () => 'ctx',
      adapter: {
        UINodeClass: UINode,
        nodeFactory: createLazyNodeFactory(UINode, { Style, ClassList }),
        pushTreeMutation: treeMod.__pushTreeMutation,
      },
    });

    const orderedSpanTexts = () => Array.from(kernel.kernelMap.values())
      .filter((e) => e.tag === 'span')
      .sort((a, b) => a.orderIndex - b.orderIndex)
      .map((e) => e.text);

    bridge(host, { skeleton: tpl.templateKey, slotData: { items: [{ id: 1, label: 'one' }, { id: 2, label: 'two' }, { id: 3, label: 'three' }] } });
    backend.compute({ width: 400, height: 800, dpr: 1 });
    assert.deepEqual(orderedSpanTexts(), ['one', 'two', 'three'], 'initial list order one,two,three: ' + JSON.stringify(orderedSpanTexts()));

    // Pure reorder [3:three, 2:two, 1:one]
    bridge(host, { skeleton: tpl.templateKey, slotData: { items: [{ id: 3, label: 'three' }, { id: 2, label: 'two' }, { id: 1, label: 'one' }] } });
    assert.equal(host.textContent, 'threetwoone');
    backend.compute({ width: 400, height: 800, dpr: 1 });
    assert.deepEqual(orderedSpanTexts(), ['three', 'two', 'one'], 'kernel orderIndex order updated to three,two,one: ' + JSON.stringify(orderedSpanTexts()));

    // Remove to [3:THREE]
    bridge(host, { skeleton: tpl.templateKey, slotData: { items: [{ id: 3, label: 'THREE' }] } });
    backend.compute({ width: 400, height: 800, dpr: 1 });
    assert.deepEqual(orderedSpanTexts(), ['THREE'], 'kernel removed spans 1 & 2 and kept updated span 3: ' + JSON.stringify(orderedSpanTexts()));
  }

  TreeMutationObserver.reset();
});

// ===========================================================================
// Test C: ③ fallback chain dirty marking — adapter {}, recordStructure-only, recordTextOnly-only
// all set root.dirty.layout === true and bump LAYOUT_VERSION via markDirtyAggregate.
// ===========================================================================

test('R5 Test C: pure text write with adapter lacking markParentDirty propagates dirty.layout to root and bumps LAYOUT_VERSION', async (t) => {
  const h = await loadRealTyporaHarness();
  if (!h) return t.skip('typo-wt-audit or src/reconcile not available');
  const { treeMod, planReconcile, parseTemplate } = h;
  const { UINode, Style, ClassList, layoutVersion, TreeMutationObserver } = treeMod;

  const tpl = parseTemplate({ key: 'r5-c-card', html: '<div class="card"><span class="cost">${cost}</span><span class="name">${name}</span></div>' });

  for (const [label, partial] of [
    ['empty adapter {}', {}],
    ['recordStructure-only', { recordStructure() {} }],
    ['recordTextOnly-only', { recordTextOnly() {} }],
  ]) {
    TreeMutationObserver.reset();
    const root = new UINode('div');
    root.dirty = { layout: false, paint: false };
    const host = new UINode('div');
    root.appendChild(host);
    host.dirty.layout = false;
    TreeMutationObserver.takeInvalidations(root);

    const bridge = makeInnerHTMLInterceptor({
      templateRegistry: new Map([[tpl.templateKey, tpl]]),
      reconcileFn: planReconcile,
      contextFingerprintOf: () => 'ctx',
      adapter: Object.assign({ UINodeClass: UINode, nodeFactory: createLazyNodeFactory(UINode, { Style, ClassList }) }, partial),
    });

    bridge(host, { skeleton: tpl.templateKey, slotData: { cost: 3, name: 'Knight' } });
    root.dirty.layout = false;
    host.dirty.layout = false;
    TreeMutationObserver.takeInvalidations(root);
    const lvBefore = layoutVersion();

    assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { cost: 5, name: 'Mage' } }).handled, true);
    assert.equal(host.textContent, '5Mage', label);
    assert.equal(root.dirty.layout, true, `${label}: root.dirty.layout propagated to true (boot.js:1756 will NOT early-return)`);
    assert.ok(layoutVersion() > lvBefore, `${label}: LAYOUT_VERSION advanced (${lvBefore} -> ${layoutVersion()})`);
  }

  TreeMutationObserver.reset();
});
