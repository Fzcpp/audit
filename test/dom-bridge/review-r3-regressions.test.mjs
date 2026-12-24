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

const typoraRoot = resolveTyporaRoot();
const reconcileDir = resolveReconcileDir();
const loadTreeModule = typoraRoot
  ? import(pathToFileURL(path.join(typoraRoot, 'compat/src/ui/tree.js')).href)
  : Promise.resolve(null);
const loadReconcileModules = reconcileDir
  ? Promise.all([
    import(pathToFileURL(path.join(reconcileDir, 'reconcile.mjs')).href),
    import(pathToFileURL(path.join(reconcileDir, 'skeleton.mjs')).href),
  ])
  : Promise.resolve(null);

test('R3-P1: switching two registered different-shape templates (tplA -> tplB) triggers adapter.suspend and structure record with previous/children', async (t) => {
  const tree = await loadTreeModule;
  const rec = await loadReconcileModules;
  if (!tree || !rec) return t.skip('typo-wt-audit or src/reconcile not available');
  const { UINode, Style, ClassList } = tree;
  const { planReconcile } = rec[0];
  const { parseTemplate } = rec[1];

  const tplA = parseTemplate({ key: 'r3-tpl-a', html: '<p class="a">${text}</p>' });
  const tplB = parseTemplate({ key: 'r3-tpl-b', html: '<section class="b"><h4>${title}</h4><span>${sub}</span></section>' });
  assert.notEqual(tplA.componentShapeKey, tplB.componentShapeKey);

  const registry = new Map([[tplA.templateKey, tplA], [tplB.templateKey, tplB]]);
  const factory = createLazyNodeFactory(UINode, { Style, ClassList });

  for (const mode of ['auto', 'virtual']) {
    const events = [];
    let suspendDepth = 0;

    const mockAdapter = {
      UINodeClass: UINode,
      nodeFactory: factory,
      suspend(fn) {
        events.push('suspend');
        suspendDepth += 1;
        try {
          return fn();
        } finally {
          suspendDepth -= 1;
        }
      },
      recordStructure(element, info) {
        assert.equal(suspendDepth, 0, 'recordStructure must be called AFTER suspend exits');
        events.push({ type: 'structure', element, op: info.op, reason: info.reason, children: info.children, previous: info.previous, fullReplace: info.fullReplace });
      },
      recordTextOnly(element) {
        events.push({ type: 'textOnly', element });
      },
      recordMount(parent, children) {
        events.push({ type: 'mount', parent, children });
      },
      markParentDirty(parent) {
        events.push({ type: 'parentDirty', parent });
        parent.dirty.layout = true;
      },
    };

    const host = new UINode('div');
    host.dirty.layout = false;

    const bridge = makeInnerHTMLInterceptor({
      templateRegistry: registry,
      reconcileFn: planReconcile,
      contextFingerprintOf: () => 'ctx',
      adapter: mockAdapter,
      nodeFactory: factory,
      reconcileInputMode: mode,
    });

    const rA = bridge(host, { skeleton: tplA.templateKey, slotData: { text: 'A' } });
    assert.equal(rA.handled, true);
    assert.equal(host.textContent, 'A');

    // Clear events array to isolate the tplB (shape-mismatch -> full rebuild) write.
    events.length = 0;
    const prevBeforeB = host._children.slice();

    const rB = bridge(host, { skeleton: tplB.templateKey, slotData: { title: 'T', sub: 'B' } });
    assert.equal(rB.handled, true, mode + ': tplB write handled:true');
    assert.equal(rB.fullRebuildApplied, true, mode + ': went through full rebuild path');
    assert.equal(rB.structureChanged, true);
    assert.equal(host.textContent, 'TB');
    assert.equal(suspendDepth, 0, 'suspend counter restored to 0');

    // Must have called adapter.suspend during the rebuild.
    assert.ok(events.includes('suspend'), mode + ': adapter.suspend was called on full rebuild');

    // Must have emitted at least one structure record with previous old children and new children.
    const structEvents = events.filter((e) => e && typeof e === 'object' && e.type === 'structure');
    assert.ok(structEvents.length >= 1, mode + ': at least one adapter.recordStructure call (not empty [] events)');
    const lastStruct = structEvents[structEvents.length - 1];
    assert.equal(lastStruct.op, 'reconcile');
    assert.equal(lastStruct.fullReplace, true);
    assert.deepEqual(lastStruct.previous, prevBeforeB, 'previous carries detached old UINode references for collection');
    assert.deepEqual(lastStruct.children, host._children.slice(), 'children matches new top-level nodes');
    for (const oldNode of prevBeforeB) {
      assert.equal(oldNode.parentElement, null, 'old children detached cleanly');
    }

    // Parent dirty also marked so LAYOUT_VERSION / layout dirty advances.
    assert.equal(host.dirty.layout, true);
    assert.ok(events.some((e) => e && typeof e === 'object' && e.type === 'parentDirty'), 'adapter.markParentDirty called');
  }
});

test('R3-P1 real tree.js root integration: adapter wired to official tree.js hooks produces structure records and LAYOUT_VERSION increment', async (t) => {
  const tree = await loadTreeModule;
  const rec = await loadReconcileModules;
  if (!tree || !rec) return t.skip('typo-wt-audit or src/reconcile not available');
  const { UINode, Style, ClassList, layoutVersion, peekInvalidations, TreeMutationObserver } = tree;
  const { planReconcile } = rec[0];
  const { parseTemplate } = rec[1];

  const tplA = parseTemplate({ key: 'r3-real-a', html: '<p class="a">${text}</p>' });
  const tplB = parseTemplate({ key: 'r3-real-b', html: '<section class="b">${title}</section>' });
  const registry = new Map([[tplA.templateKey, tplA], [tplB.templateKey, tplB]]);
  const factory = createLazyNodeFactory(UINode, { Style, ClassList });

  TreeMutationObserver.reset();
  const root = new UINode('div');
  root._ownerDocument = {};
  const host = new UINode('div');
  host.appendChild(new UINode('i')); // ensure root attached and existing entry baseline
  root.appendChild(host);
  host.takeInvalidations ? host.takeInvalidations(root) : TreeMutationObserver.takeInvalidations(root);

  // Typora adapter hooking bridge notifications to official public tree.js interfaces:
  // - suspend: batches records (here identity wrapper using public official calls below)
  // - pushTreeMutation: implemented via official public APIs (`replaceChildren`? check) or
  //   official `markDirty('layout')` + `appendChild`/`removeChild` structure recording.
  // Use official public `node.markDirty('layout')` (bumps LAYOUT_VERSION + records style mutation)
  // and official DOM structure notifications via `appendChild` on a staging node? Better:
  // typora exports `recordViewportInvalidation` and `TreeMutationObserver.takeInvalidations`,
  // and official `innerHTML` setter pushTreeMutation pattern is mirrored by calling official
  // `markDirty('layout')` on host + `element.dispatchEvent`? Check what creates structure records:
  // official `appendChild`/`insertBefore`/`removeChild` push structure records via recordStructureMutation!
  // For our adapter we bridge `pushTreeMutation` using official `recordStructure` via `insertBefore`? No:
  // Instead bridge via `markDirty` + verify both LAYOUT_VERSION increment and invalidation records exist.
  const pushed = [];
  const adapter = {
    UINodeClass: UINode,
    nodeFactory: factory,
    pushTreeMutation(kind, target, extra) {
      pushed.push({ kind, target, extra });
    },
    markParentDirty(parent) {
      // Official public API on real UINode: bumps LAYOUT_VERSION and pushes mutation record
      // into TREE_MUTATION_RECORDS.
      parent.markDirtyAggregate('layout');
      parent.markDirty('layout');
    },
  };

  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: registry,
    reconcileFn: planReconcile,
    contextFingerprintOf: () => 'ctx',
    adapter,
    nodeFactory: factory,
    reconcileInputMode: 'auto',
  });

  assert.equal(bridge(host, { skeleton: tplA.templateKey, slotData: { text: 'hello' } }).handled, true);
  TreeMutationObserver.takeInvalidations(root);
  const lvBefore = layoutVersion();
  const invalidationsBefore = peekInvalidations(root).length;

  const rB = bridge(host, { skeleton: tplB.templateKey, slotData: { title: 'world' } });
  assert.equal(rB.handled, true);
  assert.equal(rB.fullRebuildApplied, true);
  assert.equal(host.textContent, 'world');

  const lvAfter = layoutVersion();
  const invalidationsAfter = peekInvalidations(root);
  assert.ok(lvAfter > lvBefore, `layoutVersion() increased (${lvBefore} -> ${lvAfter})`);
  assert.ok(invalidationsAfter.length > invalidationsBefore, `peekInvalidations(root) grew (${invalidationsBefore} -> ${invalidationsAfter.length})`);
  // Bridge emitted explicit structure remove + rebuild intents to adapter.pushTreeMutation:
  assert.ok(pushed.some((p) => p.kind === 'structure' && p.extra && p.extra.op === 'rebuild'));
  assert.ok(pushed.some((p) => p.kind === 'structure' && p.extra && p.extra.op === 'remove' && p.extra.child && p.extra.child.tagName === 'P'));

  TreeMutationObserver.reset();
});

test('R3-P1 fallback dirty mark without any adapter hooks and with applyOps injected path also marked', async (t) => {
  const rec = await loadReconcileModules;
  const { planReconcile } = rec ? rec[0] : { planReconcile: null };
  const parseTemplate = rec ? rec[1].parseTemplate : null;
  if (!planReconcile || !parseTemplate) return t.skip('src/reconcile not available');

  // 1) No adapter at all: full rebuild sets element.dirty.layout = true
  const tplA = parseTemplate({ key: 'r3-f1', html: '<p>${text}</p>' });
  const tplB = parseTemplate({ key: 'r3-f2', html: '<div><span>${a}</span><b>${b}</b></div>' });
  const registry = new Map([[tplA.templateKey, tplA], [tplB.templateKey, tplB]]);
  const host = { tagName: 'DIV', nodeType: 1, _children: [], attrs: {}, _classes: new Set(), dirty: { layout: false, paint: false } };

  const bridgeNoAdapter = makeInnerHTMLInterceptor({
    templateRegistry: registry,
    reconcileFn: planReconcile,
    reconcileInputMode: 'virtual',
  });
  assert.equal(bridgeNoAdapter(host, { skeleton: tplA.templateKey, slotData: { text: 'x' } }).handled, true);
  host.dirty.layout = false;
  assert.equal(bridgeNoAdapter(host, { skeleton: tplB.templateKey, slotData: { a: '1', b: '2' } }).handled, true);
  assert.equal(host.textContent ? host.textContent : host._children.length > 0, true);
  assert.equal(host.dirty.layout, true, 'fallback sets element.dirty.layout = true');

  // 2) Injected adapter.applyOps on full rebuild is used (not bypassed), wrapped in suspend, and parent dirty marked.
  const calls = [];
  let inSuspend = false;
  const host2 = { tagName: 'DIV', nodeType: 1, _children: [], attrs: {}, _classes: new Set(), dirty: { layout: false } };
  const bridgeAdapterApply = makeInnerHTMLInterceptor({
    templateRegistry: registry,
    reconcileFn: planReconcile,
    reconcileInputMode: 'virtual',
    adapter: {
      suspend(fn) { inSuspend = true; calls.push('suspend'); try { return fn(); } finally { inSuspend = false; } },
      applyOps(el, ops, meta) {
        assert.equal(inSuspend, true, 'adapter.applyOps called inside suspend');
        calls.push({ applyOpsCount: ops.length, firstOp: ops[0] && ops[0].op, fullReplace: meta && meta.fullReplace });
        for (const op of ops) {
          if (op.op === 'fullReplace') el._children = op.children.slice();
          else if (op.op === 'insertBefore' && op.node) {
            if (!op.node.tagName) { op.node.tagName = (op.node.tag || 'div').toUpperCase(); op.node.nodeType = 1; }
            op.node.parentElement = el;
            if (!op.node._children) op.node._children = op.node.children || [];
            el._children.push(op.node);
          } else if (op.op === 'remove' && op.node) {
            const idx = el._children.indexOf(op.node);
            if (idx !== -1) el._children.splice(idx, 1);
          }
        }
        return { applied: true };
      },
      recordStructure(el, info) {
        assert.equal(inSuspend, false, 'recordStructure called after suspend');
        calls.push({ recordStructure: true, op: info.op });
      },
      markParentDirty(el) { calls.push('markParentDirty'); el.dirty.layout = true; },
    },
  });

  assert.equal(bridgeAdapterApply(host2, { skeleton: tplA.templateKey, slotData: { text: 'x' } }).handled, true);
  calls.length = 0;
  assert.equal(bridgeAdapterApply(host2, { skeleton: tplB.templateKey, slotData: { a: '1', b: '2' } }).handled, true);
  assert.ok(calls.includes('suspend'));
  assert.ok(calls.some((c) => c && typeof c === 'object' && c.applyOpsCount > 0 && c.firstOp === 'fullReplace'), 'adapter.applyOps received fullReplace op');
  assert.ok(calls.some((c) => c && typeof c === 'object' && c.recordStructure === true));
  assert.ok(calls.includes('markParentDirty'));
});
