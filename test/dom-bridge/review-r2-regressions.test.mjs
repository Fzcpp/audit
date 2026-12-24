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
  // Prefer this checkout's own src/reconcile via import.meta.url (merged in tower-base).
  // Only fall back to git-common-dir main checkout's audit/src/reconcile when testing
  // from a pre-merge branch worktree that predates reconcile.mjs.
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

test('R2-P1 repro 1 (real UINode + planReconcile, auto & virtual): hit -> native innerHTML fallback -> same-template hit renders SECOND', async (t) => {
  const tree = await loadTreeModule;
  const rec = await loadReconcileModules;
  if (!tree || !rec) return t.skip('typo-wt-audit or src/reconcile not available');
  const { UINode, Style, ClassList } = tree;
  const { planReconcile } = rec[0];
  const { parseTemplate } = rec[1];

  const tplA = parseTemplate({ key: 'r2-tpl-a', html: '<p class="c">${text}</p>' });
  const tplB = parseTemplate({ key: 'r2-tpl-b', html: '<span class="s">B:${y}</span>' });
  const registry = new Map([[tplA.templateKey, tplA], [tplB.templateKey, tplB]]);
  const factory = createLazyNodeFactory(UINode, { Style, ClassList });

  for (const mode of ['auto', 'virtual']) {
    const host = new UINode('div');
    const bridge = makeInnerHTMLInterceptor({
      templateRegistry: registry,
      reconcileFn: planReconcile,
      contextFingerprintOf: () => 'ctx',
      nodeFactory: factory,
      reconcileInputMode: mode,
    });

    const r1 = bridge(host, { skeleton: tplA.templateKey, slotData: { text: 'first' } });
    assert.equal(r1.handled, true, mode + ': initial write handled');
    assert.equal(host.textContent, 'first');

    const miss = bridge(host, '<span>interim</span>');
    assert.equal(miss.handled, false);
    assert.equal(miss.fallback, 'parseFragment');
    host.innerHTML = '<b>INTERIM</b>';
    assert.equal(host.textContent, 'INTERIM');

    const r3 = bridge(host, { skeleton: tplA.templateKey, slotData: { text: 'SECOND' } });
    assert.equal(r3.handled, true, mode + ': second bridge write must be handled:true');
    assert.equal(host.textContent, 'SECOND', mode + ': DOM must be SECOND, got ' + host.textContent);
    assert.equal(host._children.length, 1);
    assert.equal(host._children[0].tagName, 'P');

    // Cross-template native fallback in between
    const host2 = new UINode('div');
    const bridge2 = makeInnerHTMLInterceptor({
      templateRegistry: registry,
      reconcileFn: planReconcile,
      contextFingerprintOf: () => 'ctx',
      nodeFactory: factory,
      reconcileInputMode: mode,
    });
    assert.equal(bridge2(host2, { skeleton: tplA.templateKey, slotData: { text: '1' } }).handled, true);
    assert.equal(host2.textContent, '1');
    host2.innerHTML = '<div>B:2</div>';
    const rLast = bridge2(host2, { skeleton: tplA.templateKey, slotData: { text: '3' } });
    assert.equal(rLast.handled, true);
    assert.equal(host2.textContent, '3');
  }
});

test('R2-P1 repro 2 (real UINode + planReconcile): external child textContent change corrected on identical slotData write', async (t) => {
  const tree = await loadTreeModule;
  const rec = await loadReconcileModules;
  if (!tree || !rec) return t.skip('typo-wt-audit or src/reconcile not available');
  const { UINode, Style, ClassList } = tree;
  const { planReconcile } = rec[0];
  const { parseTemplate } = rec[1];

  const tpl = parseTemplate({
    key: 'card-r2',
    html: '<div class="card"><span class="cost">${cost}</span><span class="name">${name}</span></div>',
  });
  const factory = createLazyNodeFactory(UINode, { Style, ClassList });

  for (const mode of ['auto', 'virtual']) {
    const host = new UINode('div');
    const bridge = makeInnerHTMLInterceptor({
      templateRegistry: new Map([[tpl.templateKey, tpl]]),
      reconcileFn: planReconcile,
      contextFingerprintOf: () => 'ctx',
      nodeFactory: factory,
      reconcileInputMode: mode,
    });

    assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { cost: 3, name: 'Knight' } }).handled, true);
    assert.equal(host.textContent, '3Knight');

    const cardDiv = host._children.find((c) => c.tagName === 'DIV');
    const nameSpanBefore = cardDiv._children.find((s) => s._classes.has('name'));
    const costSpan = cardDiv._children.find((s) => s._classes.has('cost'));
    costSpan.textContent = '99';
    assert.equal(host.textContent, '99Knight');

    const r2 = bridge(host, { skeleton: tpl.templateKey, slotData: { cost: 3, name: 'Knight' } });
    assert.equal(r2.handled, true);
    assert.equal(host.textContent, '3Knight', mode + ': external textContent write must be repaired');
    assert.equal(cardDiv._children.find((s) => s._classes.has('name')), nameSpanBefore, 'unchanged sibling identity preserved');
  }
});

test('R2-P1 repro 3 (real UINode + planReconcile): external appendChild is removed by reconcile (no leftover nodes)', async (t) => {
  const tree = await loadTreeModule;
  const rec = await loadReconcileModules;
  if (!tree || !rec) return t.skip('typo-wt-audit or src/reconcile not available');
  const { UINode, Style, ClassList } = tree;
  const { planReconcile } = rec[0];
  const { parseTemplate } = rec[1];

  const tpl = parseTemplate({
    key: 'list-r2',
    html: '<div class="wrap"><h3>${title}</h3>${items}</div>',
    fragments: { items: { itemTemplate: '<span>${label}</span>', key: 'id' } },
  });
  const factory = createLazyNodeFactory(UINode, { Style, ClassList });

  for (const mode of ['auto', 'virtual']) {
    const host = new UINode('div');
    const bridge = makeInnerHTMLInterceptor({
      templateRegistry: new Map([[tpl.templateKey, tpl]]),
      reconcileFn: planReconcile,
      contextFingerprintOf: () => 'ctx',
      nodeFactory: factory,
      reconcileInputMode: mode,
    });

    assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { title: 'A', items: [{ id: 1, label: 'ONE' }] } }).handled, true);
    assert.equal(host.textContent, 'AONE');

    const inner = host._children.find((c) => c.tagName === 'DIV');
    const external = new UINode('span');
    external.textContent = 'EXTERNAL';
    inner.appendChild(external);
    assert.ok(host.textContent.includes('EXTERNAL'));

    const r2 = bridge(host, {
      skeleton: tpl.templateKey,
      slotData: { title: 'B', items: [{ id: 1, label: 'one' }, { id: 2, label: 'two' }] },
    });
    assert.equal(r2.handled, true);
    assert.equal(host.textContent, 'Bonetwo', mode + ': got ' + host.textContent + ', expected Bonetwo');
  }
});

test('R2 retention: [1,2,3]->[2,3]->[4,5,2,3] still yields fourfivetwothree with surviving UINode identity in virtual & auto', async (t) => {
  const tree = await loadTreeModule;
  const rec = await loadReconcileModules;
  if (!tree || !rec) return t.skip('typo-wt-audit or src/reconcile not available');
  const { UINode, Style, ClassList } = tree;
  const { planReconcile } = rec[0];
  const { parseTemplate } = rec[1];

  const tpl = parseTemplate({
    key: 'simple-list-r2',
    html: '<div>${items}</div>',
    fragments: { items: { itemTemplate: '<span>${label}</span>', key: 'id' } },
  });
  const factory = createLazyNodeFactory(UINode, { Style, ClassList });

  for (const mode of ['virtual', 'auto']) {
    const host = new UINode('div');
    const bridge = makeInnerHTMLInterceptor({
      templateRegistry: new Map([[tpl.templateKey, tpl]]),
      reconcileFn: planReconcile,
      contextFingerprintOf: () => 'ctx',
      nodeFactory: factory,
      reconcileInputMode: mode,
    });
    bridge(host, { skeleton: tpl.templateKey, slotData: { items: [{ id: 1, label: 'one' }, { id: 2, label: 'two' }, { id: 3, label: 'three' }] } });
    bridge(host, { skeleton: tpl.templateKey, slotData: { items: [{ id: 2, label: 'two' }, { id: 3, label: 'three' }] } });
    const innerDiv = host._children.find((c) => c.tagName === 'DIV');
    const spanTwo = innerDiv._children.find((s) => s.textContent === 'two');
    const spanThree = innerDiv._children.find((s) => s.textContent === 'three');
    assert.ok(spanTwo && spanThree);

    const r3 = bridge(host, {
      skeleton: tpl.templateKey,
      slotData: { items: [{ id: 4, label: 'four' }, { id: 5, label: 'five' }, { id: 2, label: 'two' }, { id: 3, label: 'three' }] },
    });
    assert.equal(r3.handled, true);
    assert.equal(host.textContent, 'fourfivetwothree', mode + ' textContent');
    assert.equal(innerDiv._children[2], spanTwo, 'id=2 UINode identity preserved in ' + mode);
    assert.equal(innerDiv._children[3], spanThree, 'id=3 UINode identity preserved in ' + mode);
  }
});

test('R2-P1 bridge clears cached planner state on every handled:false branch (miss, unsafe slot, disallowed fullReplace, needsFallback)', () => {
  const fakeTemplate = { skeletonFingerprint: 'sk-r2', targetTag: 'DIV', contextFingerprint: 'ctx', fastEligible: true };
  const registry = new Map([['sk-r2', fakeTemplate]]);
  const reconcileFn = (_old, _t, slotData) => {
    if (slotData && slotData.mode === 'full') {
      return { fullReplace: true, reason: 'ineligible-template:custom', ops: [{ op: 'fullReplace', reason: 'x' }], counters: {}, tree: null };
    }
    return { ops: [], tree: { type: 'root', children: [] } };
  };
  const bridge = makeInnerHTMLInterceptor({ templateRegistry: registry, reconcileFn, contextFingerprintOf: () => 'ctx' });
  const host = { tagName: 'DIV', _children: [], attrs: {}, _classes: new Set() };

  assert.equal(bridge(host, { skeleton: 'sk-r2', slotData: {} }).handled, true);

  fakeTemplate.slots = [{ kind: 'text', name: 't' }];
  const unsafe = bridge(host, { skeleton: 'sk-r2', slotData: { t: '<script>' } });
  assert.equal(unsafe.handled, false);
  assert.equal(unsafe.fallback, 'parseFragment');

  fakeTemplate.slots = undefined;
  assert.equal(bridge(host, '<b>unregistered</b>').handled, false);
  assert.equal(bridge(host, { skeleton: 'sk-r2', slotData: { mode: 'full' } }, {}, { allowPlanFullReplace: false }).handled, false);
});
