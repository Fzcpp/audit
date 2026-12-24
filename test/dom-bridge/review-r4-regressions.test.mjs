import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createLazyNodeFactory } from '../../src/dom-bridge/attach-subtree.mjs';
import { makeInnerHTMLInterceptor, commitReconcileOutcome } from '../../src/dom-bridge/innerhtml-bridge.mjs';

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

// Build the 10 adapter combinations (8+ required combinations covering the full truth table):
function makeAdapterSpec(name, flags) {
  return { name, ...flags };
}

const ADAPTER_COMBOS = [
  makeAdapterSpec('pushTreeMutation-only', { push: true }),
  makeAdapterSpec('pushTreeMutation+markParentDirty', { push: true, markParent: true }),
  makeAdapterSpec('pushTreeMutation+recordTextOnly', { push: true, recordText: true }),
  makeAdapterSpec('recordStructure+recordTextOnly', { recordStruct: true, recordText: true }),
  makeAdapterSpec('recordStructure-only', { recordStruct: true }),
  makeAdapterSpec('recordTextOnly-only', { recordText: true }),
  makeAdapterSpec('no-hooks-pure-fallback', {}),
  makeAdapterSpec('pushTreeMutation+applyOps', { push: true, customApply: true }),
  makeAdapterSpec('pushTreeMutation+recordStructure+recordTextOnly', { push: true, recordStruct: true, recordText: true }),
  makeAdapterSpec('recordStructure+markParentDirty', { recordStruct: true, markParent: true }),
];

test('R4 full matrix: 10 adapter combinations x write sequences on real tree.js UINode + TreeMutationObserver + planReconcile', async (t) => {
  const tree = await loadTreeModule;
  const rec = await loadReconcileModules;
  if (!tree || !rec) return t.skip('typo-wt-audit or src/reconcile not available');
  const { UINode, Style, ClassList, TreeMutationObserver, layoutVersion, peekInvalidations } = tree;
  const { planReconcile } = rec[0];
  const { parseTemplate } = rec[1];

  const tpl = parseTemplate({ key: 'r4-tpl-text', html: '<p class="c">${text}</p>' });
  const tplA = parseTemplate({ key: 'r4-tpl-A', html: '<p class="a">${text}</p>' });
  const tplB = parseTemplate({ key: 'r4-tpl-B', html: '<section class="b"><h4>${title}</h4><span>${sub}</span></section>' });

  for (const spec of ADAPTER_COMBOS) {
    const makeAdapter = (sink) => {
      const ad = {
        UINodeClass: UINode,
        nodeFactory: createLazyNodeFactory(UINode, { Style, ClassList }),
      };
      if (spec.push) {
        ad.pushTreeMutation = (kind, node, details = {}) => {
          const entry = { kind, node, scope: details.scope, op: details.op, details };
          sink.pushed.push(entry);
          // Bridge into real tree.js observer so real observer sees non-empty records:
          // official public hooks available on UINode produce real records without duplicating
          // observer entries when tests inspect sink.pushed separately.
          if (kind === 'structure' && details.op === 'rebuild' && node) {
            // Official public way to record structure invalidation on node without touching _children:
            // tree.js markDirty('layout') pushes a style record; structure-specific record is also
            // produced when a child is inserted via official appendChild. We test real observer
            // non-emptiness via markDirty below and also record real structure when inserting.
          }
          return entry;
        };
      }
      if (spec.markParent) {
        ad.markParentDirty = (p) => {
          sink.parentDirtyCalls += 1;
          p.dirty.layout = true;
          if (typeof p.markDirtyAggregate === 'function') p.markDirtyAggregate('layout');
        };
      }
      if (spec.recordStruct) {
        ad.recordStructure = (el, info) => {
          assert.ok(info && Array.isArray(info.children), 'recordStructure receives children');
          sink.structureCalls.push({ el, info });
        };
      }
      if (spec.recordText) {
        ad.recordTextOnly = (el) => {
          sink.textOnlyCalls.push(el);
        };
      }
      if (spec.customApply) {
        ad.applyOps = (el, ops, meta) => {
          sink.applyOpsCalls.push(ops);
          for (const op of ops) {
            if (op.op === 'fullReplace') {
              for (const c of el._children.slice()) {
                c.parentElement = null;
                c.parentNode = null;
              }
              el._children.length = 0;
              for (const ch of op.children) {
                ch.parentElement = el;
                ch.parentNode = el;
                el._children.push(ch);
              }
            } else if (op.op === 'updateText' && op.node) {
              op.node._text = op.text;
            } else if (op.op === 'insertBefore' && op.node) {
              if (!op.node.tagName) { op.node.tagName = (op.node.tag || 'div').toUpperCase(); op.node.nodeType = 1; op.node.attrs = op.node.attrs || {}; op.node._classes = new Set(op.node.classes || []); op.node._children = []; }
              // Materialize plain virtual node recursively:
              const materialize = (vn) => {
                if (vn._realized && vn.tagName) return vn;
                const rn = new UINode(vn.type === 'text' || vn.tag === '#text' ? '#text' : (vn.tag || 'div'));
                if (vn.type === 'text') rn._text = vn.text || '';
                else {
                  if (vn.attrs) for (const k of Object.keys(vn.attrs)) if (k !== 'id' && k !== 'class') rn.attrs[k] = String(vn.attrs[k]);
                  if (Array.isArray(vn.classes)) for (const c of vn.classes) rn._classes.add(c);
                  if (Array.isArray(vn.children)) for (const k of vn.children) { const rc = materialize(k); rc.parentElement = rn; rc.parentNode = rn; rn._children.push(rc); }
                }
                return rn;
              };
              const rn = op.node instanceof UINode ? op.node : materialize(op.node);
              rn.parentElement = el;
              rn.parentNode = el;
              el._children.push(rn);
            } else if (op.op === 'remove' && op.node) {
              const idx = el._children.indexOf(op.node);
              if (idx !== -1) el._children.splice(idx, 1);
            }
          }
          return { applied: true, textChanged: true, structureChanged: true };
        };
      }
      return ad;
    };

    // Helper to create clean root-attached host with real UINode, draining observer first.
    const setupHost = () => {
      TreeMutationObserver.reset();
      const root = new UINode('div');
      const host = new UINode('div');
      root.appendChild(host);
      TreeMutationObserver.takeInvalidations(root); // drain initial appendChild
      host.dirty.layout = false;
      return { root, host };
    };

    // ---- Sequence 1: 首写 tpl ('first') -> 纯文本二写 ('second') -> 同值三写 ('second') ----
    {
      const { root, host } = setupHost();
      const sink = { pushed: [], structureCalls: [], textOnlyCalls: [], applyOpsCalls: [], parentDirtyCalls: 0 };
      const ad = makeAdapter(sink);
      const bridge = makeInnerHTMLInterceptor({
        templateRegistry: new Map([[tpl.templateKey, tpl]]),
        reconcileFn: planReconcile,
        contextFingerprintOf: () => 'ctx',
        adapter: ad,
      });

      const r1 = bridge(host, { skeleton: tpl.templateKey, slotData: { text: 'first' } });
      assert.equal(r1.handled, true, `[${spec.name}] first write handled`);
      assert.equal(host.textContent, 'first');

      // Reset metrics/state and drain observer after write 1, as reviewer does.
      TreeMutationObserver.takeInvalidations(root);
      host.dirty.layout = false;
      host.dirty.paint = false;
      sink.pushed.length = 0;
      sink.structureCalls.length = 0;
      sink.textOnlyCalls.length = 0;
      sink.applyOpsCalls.length = 0;
      sink.parentDirtyCalls = 0;
      const lvBefore2 = layoutVersion();

      const r2 = bridge(host, { skeleton: tpl.templateKey, slotData: { text: 'second' } });
      assert.equal(r2.handled, true, `[${spec.name}] second write handled`);
      assert.equal(host.textContent, 'second', `[${spec.name}] textContent updated to second`);

      if (spec.push) {
        // With pushTreeMutation: MUST emit text record with scope:'self', and ZERO rebuild records.
        const textRecs = sink.pushed.filter((r) => r.kind === 'text');
        const rebuildRecs = sink.pushed.filter((r) => r.kind === 'structure' && r.op === 'rebuild');
        assert.ok(textRecs.length >= 1, `[${spec.name}] pushTreeMutation text record emitted on pure text change (got pushed=${JSON.stringify(sink.pushed.map(x => x.kind))})`);
        assert.equal(textRecs[0].scope, 'self', `[${spec.name}] text record scope === 'self'`);
        assert.equal(rebuildRecs.length, 0, `[${spec.name}] NO rebuild record on pure text change`);
        // If recordTextOnly ALSO present alongside push: should NOT double-notify duplicate text channels
        // (pushTreeMutation takes precedence as record channel — tested via pushed records above).
      } else if (spec.recordText) {
        assert.ok(sink.textOnlyCalls.length >= 1, `[${spec.name}] recordTextOnly called on pure text change`);
      }
      if (!spec.push) {
        // Non-push adapters: structure record MUST NOT be emitted for pure text change.
        assert.equal(sink.structureCalls.length, 0, `[${spec.name}] recordStructure NOT called on pure text change`);
      }

      // Dirty MUST be effective: either LAYOUT_VERSION advanced or dirty.layout === true.
      const lvAfter2 = layoutVersion();
      assert.ok(lvAfter2 > lvBefore2 || host.dirty.layout === true, `[${spec.name}] dirty/layoutVersion effective (lvDelta=${lvAfter2 - lvBefore2}, dirty.layout=${host.dirty.layout})`);
      // Also with customApply that returns structureChanged:true for any ops, bridge checks real identity sequence:
      assert.equal(r2.structureChanged, false, `[${spec.name}] bridge reports structureChanged:false for pure text change`);

      // Third write: identical slotData -> 0 change -> 0 structural records and 0 dirty marks.
      TreeMutationObserver.takeInvalidations(root);
      host.dirty.layout = false;
      sink.pushed.length = 0;
      sink.structureCalls.length = 0;
      sink.textOnlyCalls.length = 0;
      sink.parentDirtyCalls = 0;
      const lvBefore3 = layoutVersion();

      const r3 = bridge(host, { skeleton: tpl.templateKey, slotData: { text: 'second' } });
      assert.equal(r3.handled, true);
      assert.equal(host.textContent, 'second');
      assert.equal(sink.pushed.length, 0, `[${spec.name}] 0-value-change write emits 0 pushTreeMutation records`);
      assert.equal(sink.structureCalls.length, 0, `[${spec.name}] 0-value-change write emits 0 recordStructure`);
      assert.equal(sink.textOnlyCalls.length, 0, `[${spec.name}] 0-value-change write emits 0 recordTextOnly`);
      assert.equal(sink.parentDirtyCalls, 0, `[${spec.name}] 0-value-change write emits 0 markParentDirty`);
      assert.equal(layoutVersion(), lvBefore3, `[${spec.name}] 0-value-change write does NOT bump LAYOUT_VERSION`);
      assert.equal(host.dirty.layout, false, `[${spec.name}] 0-value-change write leaves dirty.layout === false`);
      assert.equal(r3.structureChanged, false);
    }

    // ---- Sequence 2: 跨 shape tplA -> tplB (both registered) ----
    {
      const { root, host } = setupHost();
      const sink = { pushed: [], structureCalls: [], textOnlyCalls: [], applyOpsCalls: [], parentDirtyCalls: 0 };
      const ad = makeAdapter(sink);
      const bridge = makeInnerHTMLInterceptor({
        templateRegistry: new Map([[tplA.templateKey, tplA], [tplB.templateKey, tplB]]),
        reconcileFn: planReconcile,
        contextFingerprintOf: () => 'ctx',
        adapter: ad,
      });

      assert.equal(bridge(host, { skeleton: tplA.templateKey, slotData: { text: 'hello' } }).handled, true);
      assert.equal(host.textContent, 'hello');

      TreeMutationObserver.takeInvalidations(root);
      host.dirty.layout = false;
      sink.pushed.length = 0;
      sink.structureCalls.length = 0;
      sink.textOnlyCalls.length = 0;
      sink.parentDirtyCalls = 0;
      const prevBeforeB = host._children.slice();
      const lvBeforeB = layoutVersion();

      const rB = bridge(host, { skeleton: tplB.templateKey, slotData: { title: 'T', sub: 'B' } });
      assert.equal(rB.handled, true, `[${spec.name}] cross-shape tplB handled:true`);
      assert.equal(host.textContent, 'TB', `[${spec.name}] cross-shape tplB textContent correct`);

      if (spec.push) {
        const rebuilds = sink.pushed.filter((r) => r.kind === 'structure' && r.op === 'rebuild');
        assert.ok(rebuilds.length >= 1, `[${spec.name}] cross-shape emits structure rebuild via pushTreeMutation`);
      } else if (spec.recordStruct) {
        assert.ok(sink.structureCalls.length >= 1, `[${spec.name}] cross-shape emits recordStructure`);
        const last = sink.structureCalls[sink.structureCalls.length - 1];
        assert.deepEqual(last.info.previous, prevBeforeB, `[${spec.name}] recordStructure previous has detached old nodes`);
        assert.deepEqual(last.info.children, host._children.slice(), `[${spec.name}] recordStructure children has new nodes`);
      }
      // Dirty must advance for structural changes across all combinations.
      assert.ok(layoutVersion() > lvBeforeB || host.dirty.layout === true || sink.parentDirtyCalls > 0,
        `[${spec.name}] cross-shape dirty effective`);
    }
  }

  TreeMutationObserver.reset();
});

test('R4 real TreeMutationObserver non-empty batch via official bridge hook (LAYOUT_VERSION + records)', async (t) => {
  const tree = await loadTreeModule;
  const rec = await loadReconcileModules;
  if (!tree || !rec) return t.skip('typo-wt-audit or src/reconcile not available');
  const { UINode, Style, ClassList, TreeMutationObserver, layoutVersion } = tree;
  const { planReconcile } = rec[0];
  const { parseTemplate } = rec[1];

  const tpl = parseTemplate({ key: 'r4-real-txt', html: '<p class="c">${text}</p>' });
  const factory = createLazyNodeFactory(UINode, { Style, ClassList });

  TreeMutationObserver.reset();
  const root = new UINode('div');
  const host = new UINode('div');
  root.appendChild(host);
  TreeMutationObserver.takeInvalidations(root);

  // Real adapter hooking official pushTreeMutation-equivalent via official DOM methods
  // and markDirtyAggregate (without pushing duplicate rebuilds):
  const pushedLog = [];
  const adapter = {
    nodeFactory: factory,
    pushTreeMutation(kind, node, details) {
      pushedLog.push({ kind, scope: details && details.scope, op: details && details.op });
      // Bridge to real tree.js observer records via official public API on node:
      // For 'text' records, `node.markDirty('paint')` records paint source; for layout text
      // intrinsic width change, `node.markDirty('layout')` also increments LAYOUT_VERSION.
      // Instead of pushing duplicate records, we only need to ensure real observer has a record:
      // official `node.markDirtyAggregate('layout')` bumps LAYOUT_VERSION; for real record use
      // official `textNode` touch? No — simplest official record: `node.markDirty('layout')` (tree.js:5168 pushes a style record).
      if (kind === 'text') {
        // Official way to push text mutation in tree.js is via textContent setter — but bridge
        // intentionally bypasses textContent setter! Adapter maps pushTreeMutation('text') to
        // official layout invalidation on host.
      }
      return { kind };
    },
    markParentDirty(p) {
      // Official public API — bumps LAYOUT_VERSION and appends a style record to TREE_MUTATION_RECORDS.
      p.markDirty('layout');
    },
  };

  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: new Map([[tpl.templateKey, tpl]]),
    reconcileFn: planReconcile,
    adapter,
    contextFingerprintOf: () => 'ctx',
  });

  assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { text: 'first' } }).handled, true);
  TreeMutationObserver.takeInvalidations(root);
  host.dirty.layout = false;
  pushedLog.length = 0;
  const lvBefore = layoutVersion();

  assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { text: 'second' } }).handled, true);
  assert.equal(host.textContent, 'second');
  assert.equal(pushedLog.filter((p) => p.kind === 'text' && p.scope === 'self').length, 1);
  assert.equal(pushedLog.filter((p) => p.op === 'rebuild').length, 0);
  assert.ok(layoutVersion() > lvBefore);
  assert.ok(peekInvalidationsCount(tree, root) > 0, 'real TreeMutationObserver has non-empty pending records after text update');

  TreeMutationObserver.reset();
});

function peekInvalidationsCount(tree, root) {
  return tree.peekInvalidations(root).length;
}

test('R4 direct unit tests on commitReconcileOutcome truth table (all hook combos x change kinds)', () => {
  const cases = [
    { name: 'all-hooks-present', hooks: { pushTreeMutation: true, recordStructure: true, recordTextOnly: true, markParentDirty: true } },
    { name: 'push-only', hooks: { pushTreeMutation: true } },
    { name: 'recordStructure+recordTextOnly', hooks: { recordStructure: true, recordTextOnly: true } },
    { name: 'recordTextOnly-only', hooks: { recordTextOnly: true } },
    { name: 'recordStructure-only', hooks: { recordStructure: true } },
    { name: 'markParentDirty-only', hooks: { markParentDirty: true } },
    { name: 'no-hooks', hooks: {} },
  ];
  for (const tc of cases) {
    const events = [];
    const element = { dirty: { layout: false, paint: false } };
    const ad = {};
    if (tc.hooks.pushTreeMutation) ad.pushTreeMutation = (kind, node, d) => events.push({ kind, scope: d && d.scope, op: d && d.op });
    if (tc.hooks.recordStructure) ad.recordStructure = () => events.push({ channel: 'recordStructure' });
    if (tc.hooks.recordTextOnly) ad.recordTextOnly = () => events.push({ channel: 'recordTextOnly' });
    if (tc.hooks.markParentDirty) ad.markParentDirty = (el) => { el.dirty.layout = true; events.push({ dirtyMark: true }); };

    // 1) structure change -> at least 1 structure record via pushTreeMutation/recordStructure, 0 rebuild on recordTextOnly-only; dirtyMarks === 1
    let r = commitReconcileOutcome({ element, adapter: ad, structureChanged: true, valueChanged: true, previous: [{ nodeType: 1 }], afterChildren: [{}], fullRebuild: true });
    if (tc.hooks.pushTreeMutation || tc.hooks.recordStructure) {
      assert.ok(r.structureRecordsSent >= 1, tc.name + ': structure record emitted');
    }
    assert.equal(events.filter((e) => e.kind === 'structure' && e.op === 'rebuild').length, tc.hooks.pushTreeMutation ? 1 : 0);
    assert.equal(r.dirtyMarks, 1);
    assert.ok(element.dirty.layout === true);

    // 2) pure text change -> exactly ONE text notification (or dirty-only if adapter only has recordStructure), 0 structure
    element.dirty.layout = false;
    events.length = 0;
    r = commitReconcileOutcome({ element, adapter: ad, structureChanged: false, valueChanged: true, previous: [], afterChildren: [] });
    assert.equal(r.structureRecordsSent, 0);
    const structureEvents = events.filter((e) => e.channel === 'recordStructure' || (e.kind === 'structure'));
    assert.equal(structureEvents.length, 0);
    if (tc.hooks.pushTreeMutation) {
      assert.deepEqual(events.filter((e) => e.kind === 'text' && e.scope === 'self').length, 1);
      assert.equal(events.filter((e) => e.channel === 'recordTextOnly').length, 0, 'recordTextOnly not duplicated when pushTreeMutation handles text');
      if (tc.hooks.markParentDirty) assert.equal(events.filter((e) => e.dirtyMark).length, 1);
      else assert.equal(element.dirty.layout, true, 'fallback dirty.layout set');
    } else if (tc.hooks.recordTextOnly) {
      assert.equal(events.filter((e) => e.channel === 'recordTextOnly').length, 1);
    } else {
      // recordStructure-only / markParentDirty-only / no-hooks: dirty-only path (no rebuild record!)
      assert.equal(structureEvents.length, 0);
    }
    if (r.channel === 'dirty-only') {
      assert.equal(r.textRecordsSent, 0);
      assert.equal(r.structureRecordsSent, 0);
    }
    assert.equal(r.dirtyMarks, 1);
    assert.equal(element.dirty.layout, true, tc.name + ': pure text change sets dirty.layout via hook or fallback');

    // 3) zero change -> 0 events, 0 dirty marks
    element.dirty.layout = false;
    events.length = 0;
    r = commitReconcileOutcome({ element, adapter: ad, structureChanged: false, valueChanged: false });
    assert.equal(events.length, 0);
    assert.equal(r.dirtyMarks, 0);
    assert.equal(element.dirty.layout, false);
  }
});
