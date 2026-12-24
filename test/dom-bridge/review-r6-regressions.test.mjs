import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createLazyNodeFactory } from '../../src/dom-bridge/attach-subtree.mjs';
import { makeInnerHTMLInterceptor } from '../../src/dom-bridge/innerhtml-bridge.mjs';
import { setAttributeGuarded } from '../../src/dom-bridge/value-guards.mjs';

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
    const treeFile = path.join(typoraRoot, 'compat/src/ui/tree.js');
    let treeSrc = rewriteRelativeImports(fs.readFileSync(treeFile, 'utf8'), path.dirname(treeFile));
    treeSrc += '\nexport { pushTreeMutation as __pushTreeMutation };\n';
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

function makeKernelRecordingStyle() {
  const entries = new Map();
  return {
    kernelV2Available: true,
    entries,
    layout(req) {
      entries.clear();
      for (const n of req.nodes || []) entries.set(n.path, { key: n.path, tag: n.tag, text: n.text || '', style: { ...(n.style || {}) }, parent: n.parent });
      return { version: 1, nodes: (req.nodes || []).map((n) => ({ path: n.path, rect: { x: 0, y: 0, w: 50, h: 10 }, content: { x: 0, y: 0, w: 50, h: 10 } })) };
    },
    layoutDelta(req) {
      if (req.reset) entries.clear();
      for (const k of req.remove || []) entries.delete(k);
      for (const u of req.upsert || []) {
        entries.set(u.path, { key: u.path, tag: u.tag, text: u.text || '', style: { ...(u.style || {}) }, parent: u.parent });
      }
      return {
        version: 2,
        nodes: (req.upsert || []).map((u) => ({ path: u.path, rect: { x: 0, y: 0, w: 50, h: 10 }, content: { x: 0, y: 0, w: 50, h: 10 } })),
        removed: req.remove || [],
      };
    },
  };
}

function findEntryByTag(kernel, tagLower) {
  const list = Array.from(kernel.entries.values()).filter((e) => String(e.tag).toLowerCase() === tagLower);
  return list.find((e) => e.style && e.style.width !== undefined) || list[0] || null;
}

function widthPxOf(styleVal) {
  if (styleVal === undefined || styleVal === null) return NaN;
  return parseFloat(String(styleVal));
}

function setupEndToEnd(h, html, rules) {
  const { treeMod, createRustBackend, planReconcile, parseTemplate } = h;
  const { UINode, Style, ClassList, TreeMutationObserver } = treeMod;

  // Load tree.js's normal ACTIVE_RULES (shared with original tree.js instance used by layoutStyleOf):
  // Important: tree.js's layoutStyleOf imported from data: URL reads data-URL module's ACTIVE_RULES!
  // So we must call data-URL module's setActiveRules AND layoutStyleOf from the same module.
  treeMod.setActiveRules(rules);
  TreeMutationObserver.reset();

  const tpl = parseTemplate({ key: 'r6-' + Math.random(), html });
  const root = new UINode('div');
  root._computed = { display: 'block' };
  const host = new UINode('article');
  root.appendChild(host);

  const kernel = makeKernelRecordingStyle();
  const backend = createRustBackend({ kernel, treeObserver: TreeMutationObserver, styleOf: treeMod.layoutStyleOf, measure: () => 10 });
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

  return { root, host, kernel, backend, bridge, tpl, treeMod, layoutStyleOf: treeMod.layoutStyleOf, TreeMutationObserver };
}

test('fresh-r1 Test 1 (style slot width:${w}px): w 100 -> 250 updates style._values, live layoutStyleOf, kernel entry and style records', async (t) => {
  const h = await loadHarness();
  if (!h) return t.skip('typora baseline not available');
  const env = setupEndToEnd(h, '<article><div class="bar" style="width:${w}px;height:10px"></div></article>', []);

  assert.equal(env.bridge(env.host, { skeleton: env.tpl.templateKey, slotData: { w: 100 } }).handled, true);
  env.backend.compute({ width: 400, height: 800, dpr: 1 });

  const bar = (function find(node) {
    if (node.tagName === 'DIV' && node._classes.has('bar')) return node;
    for (const c of node._children || []) { const r = find(c); if (r) return r; }
    return null;
  })(env.host);
  assert.ok(bar);
  assert.equal(bar.style._values.width, '100px');
  assert.equal(String(env.layoutStyleOf(bar).width), '100px');
  assert.equal(widthPxOf(findEntryByTag(env.kernel, 'div').style.width), 100);

  // Reset flags & drain records to observe second-write effects cleanly.
  TreeMutationObserverSafeDrain(env.TreeMutationObserver, env.root);
  bar.clearDirty && bar.clearDirty();
  bar.dirty.layout = false;

  const r2 = env.bridge(env.host, { skeleton: env.tpl.templateKey, slotData: { w: 250 } });
  assert.equal(r2.handled, true);
  assert.equal(bar.style._values.width, '250px');

  // Check records in real TREE_MUTATION_RECORDS BEFORE running backend:
  const recs = env.TreeMutationObserver.peekInvalidations(env.root);
  const styleRecs = recs.filter((r) => r.kind === 'style');
  assert.ok(styleRecs.some((r) => r.node === bar), 'style record targets bar directly');
  assert.equal(recs.filter((r) => r.kind === 'text' && r.node === env.host).length, 0, 'no fake text record on host ARTICLE for pure style change');

  assert.equal(String(env.layoutStyleOf(bar).width), '250px', 'live layoutStyleOf(bar).width is 250px');
  env.backend.compute({ width: 400, height: 800, dpr: 1 });
  assert.equal(widthPxOf(findEntryByTag(env.kernel, 'div').style.width), 250, `kernel entry style.width is 250 (got ${findEntryByTag(env.kernel, 'div').style.width})`);
});

test('fresh-r1 Test 2 (same-count class swap narrow -> wide): RULE_CANDIDATE_CACHE cleared, layoutStyleOf & kernel = 300px, style records on bar', async (t) => {
  const h = await loadHarness();
  if (!h) return t.skip('typora baseline not available');
  const env = setupEndToEnd(h, '<article><div class="${cls}">x</div></article>', [
    { selector: '.narrow', style: { width: '40px' } },
    { selector: '.wide', style: { width: '300px' } },
  ]);

  env.bridge(env.host, { skeleton: env.tpl.templateKey, slotData: { cls: 'narrow' } });
  env.backend.compute({ width: 400, height: 800, dpr: 1 });

  const bar = findTag(env.host, 'DIV');
  assert.ok(bar, 'found bar DIV');
  assert.equal(String(env.layoutStyleOf(bar).width), '40px');
  assert.equal(widthPxOf(findEntryByTag(env.kernel, 'div').style.width), 40);

  TreeMutationObserverSafeDrain(env.TreeMutationObserver, env.root);
  bar.dirty.layout = false;

  assert.equal(env.bridge(env.host, { skeleton: env.tpl.templateKey, slotData: { cls: 'wide' } }).handled, true);
  assert.deepEqual(Array.from(bar._classes), ['wide']);

  const recs = env.TreeMutationObserver.peekInvalidations(env.root);
  const styleRecsForBar = recs.filter((r) => r.kind === 'style' && r.node === bar);
  assert.ok(styleRecsForBar.length >= 1, 'kind:style records point to bar (got ' + JSON.stringify(recs.map(r => ({ kind: r.kind, tag: r.node && r.node.tagName }))) + ')');
  assert.equal(recs.filter((r) => r.kind === 'text').length, 0, 'no text records on pure class change');

  assert.equal(String(env.layoutStyleOf(bar).width), '300px', 'live layoutStyleOf width = 300px');
  env.backend.compute({ width: 400, height: 800, dpr: 1 });
  assert.equal(widthPxOf(findEntryByTag(env.kernel, 'div').style.width), 300, 'kernel entry style.width = 300');
});

test('fresh-r1 Test 3 (data-mode off -> on with [data-mode=...] rules): layoutStyleOf and kernel width = 300px', async (t) => {
  const h = await loadHarness();
  if (!h) return t.skip('typora baseline not available');
  const env = setupEndToEnd(h, '<article><div data-mode="${m}">hi</div></article>', [
    { selector: '[data-mode="off"]', style: { width: '40px' } },
    { selector: '[data-mode="on"]', style: { width: '300px' } },
  ]);

  env.bridge(env.host, { skeleton: env.tpl.templateKey, slotData: { m: 'off' } });
  env.backend.compute({ width: 400, height: 800, dpr: 1 });
  const bar = findTag(env.host, 'DIV');
  assert.ok(bar, 'found bar DIV');
  assert.equal(String(env.layoutStyleOf(bar).width), '40px');

  assert.equal(env.bridge(env.host, { skeleton: env.tpl.templateKey, slotData: { m: 'on' } }).handled, true);
  assert.equal(bar.attrs['data-mode'], 'on');
  assert.equal(String(env.layoutStyleOf(bar).width), '300px', 'live layoutStyleOf width = 300px after data-mode on');

  env.backend.compute({ width: 400, height: 800, dpr: 1 });
  assert.equal(widthPxOf(findEntryByTag(env.kernel, 'div').style.width), 300, 'kernel entry width = 300');
});

test('fresh-r1 Test 4 (value-guards default ctx undefined / {}): setAttributeGuarded invalidates _computed, RULE_CANDIDATE_CACHE, and marks node dirty', async (t) => {
  const h = await loadHarness();
  if (!h) return t.skip('typora baseline not available');
  const { treeMod } = h;
  const { UINode, setActiveRules, layoutStyleOf, TreeMutationObserver } = treeMod;

  setActiveRules([
    { selector: '.narrow', style: { width: '40px' } },
    { selector: '.wide', style: { width: '300px' } },
  ]);

  // style attribute via default {} ctx
  const el = new UINode('div');
  el.style.width = '20px';
  assert.equal(String(layoutStyleOf(el).width), '20px');
  el.clearDirty && el.clearDirty();
  el.dirty.layout = false;
  TreeMutationObserver.reset();

  const rStyle = setAttributeGuarded(el, 'style', 'width: 200px');
  assert.equal(rStyle.changed, true);
  assert.equal(rStyle.dirty, 'layout');
  assert.equal(String(layoutStyleOf(el).width), '200px', 'layoutStyleOf updates to 200px under default ctx');
  assert.equal(el.dirty.layout, true, 'el.dirty.layout is true');
  const recs = takeBatch(TreeMutationObserver, null);
  assert.ok(recs.some((r) => r.kind === 'style'), 'official style record emitted into TreeMutationObserver');

  // class narrow -> wide via default ctx (candidate rules pre-read first to populate RULE_CANDIDATE_CACHE!)
  const el2 = new UINode('div');
  el2._classes = new Set(['narrow']);
  assert.equal(String(layoutStyleOf(el2).width), '40px');
  assert.equal(treeMod.candidateRulesForNode(el2).some((r) => r.selector === '.narrow'), true);

  setAttributeGuarded(el2, 'class', 'wide');
  assert.equal(String(layoutStyleOf(el2).width), '300px', 'narrow -> wide clears RULE_CANDIDATE_CACHE and updates layoutStyleOf to 300px');

  setActiveRules([]);
});

test('fresh-r1 Test 5 (recordTextOnly non-official adapter): pure style change passes styleChanged:true and textChanged:false', async (t) => {
  const h = await loadHarness();
  if (!h) return t.skip('typora baseline not available');
  const { planReconcile, parseTemplate, treeMod } = h;
  const { UINode } = treeMod;

  const tpl = parseTemplate({ key: 'r6-textonly', html: '<div class="box" style="width:${w}px">hello</div>' });
  const host = new UINode('div');
  const calls = [];
  const bridge = makeInnerHTMLInterceptor({
    templateRegistry: new Map([[tpl.templateKey, tpl]]),
    reconcileFn: planReconcile,
    contextFingerprintOf: () => 'ctx',
    adapter: {
      UINodeClass: UINode,
      recordTextOnly(el, info) {
        calls.push({ el, info });
      },
    },
  });

  assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { w: 100 } }).handled, true);
  calls.length = 0;

  assert.equal(bridge(host, { skeleton: tpl.templateKey, slotData: { w: 250 } }).handled, true);
  assert.ok(calls.length >= 1, 'recordTextOnly called');
  const last = calls[calls.length - 1];
  assert.equal(last.info.styleChanged, true, 'styleChanged === true passed');
  assert.equal(last.info.textChanged, false, 'textChanged === false (style change is NOT misreported as text)');
  assert.ok(Array.isArray(last.info.styleChangedNodes) && last.info.styleChangedNodes.length >= 1);
});

function TreeMutationObserverSafeDrain(TO, root) {
  TO.takeInvalidations(root);
}

function takeBatch(TO, root) {
  const b = TO.takeInvalidations(root);
  return b && b.records ? b.records : (Array.isArray(b) ? b : []);
}

function findTag(node, tagName) {
  if (!node) return null;
  if (node.tagName === tagName) return node;
  for (const c of node._children || []) { const r = findTag(c, tagName); if (r) return r; }
  return null;
}
