import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { makeInnerHTMLInterceptor } from '../../src/dom-bridge/innerhtml-bridge.mjs';
import { findTyporaRoot } from './helpers.mjs';

async function loadRealTyporaModules() {
  const typoraRoot = findTyporaRoot();
  if (!typoraRoot) return null;
  const [tree, painter, rb] = await Promise.all([
    import(pathToFileURL(path.join(typoraRoot, 'compat/src/ui/tree.js')).href),
    import(pathToFileURL(path.join(typoraRoot, 'compat/src/ui/painter.js')).href),
    import(pathToFileURL(path.join(typoraRoot, 'src/layout/rust-backend.js')).href),
  ]);
  return { tree, painter, rb };
}

test('R1 P1-1: plain mock host with no factories syncs _text, text, textContent, data and nodeValue consistently', () => {
  const host = { nodeType: 1, tagName: 'DIV', _children: [], _text: '' };
  const bridge = makeInnerHTMLInterceptor({ reconcileFn: () => ({ ops: [] }) });

  const r1 = bridge(host, '开');
  assert.equal(r1.kind, 'textOnly');
  assert.equal(r1.shortCircuited, true);
  assert.equal(host.childNodes.length, 1);
  const tn = host.childNodes[0];
  assert.equal(tn.nodeType, 3);
  assert.equal(host.textContent, '开');
  assert.equal(tn._text, '开');
  assert.equal(tn.text, '开');
  assert.equal(tn.textContent, '开');
  assert.equal(tn.data, '开');
  assert.equal(tn.nodeValue, '开');

  const r2 = bridge(host, '关');
  assert.equal(r2.kind, 'textOnly');
  assert.equal(r2.structureChanged, false);
  assert.equal(host.childNodes[0], tn, 'same generic Text node reused in place');
  assert.equal(host.textContent, '关');
  assert.equal(tn._text, '关');
  assert.equal(tn.text, '关', 'stale .text must not remain after in-place update');
  assert.equal(tn.textContent, '关');
  assert.equal(tn.data, '关');
  assert.equal(tn.nodeValue, '关');

  // Write after emptyClear on a plain mock host also keeps textContent working.
  bridge(host, '');
  assert.equal(host.textContent, '');
  assert.equal(host.childNodes.length, 0);
  bridge(host, '再来');
  assert.equal(host.textContent, '再来');
  assert.equal(host.childNodes[0].textContent, '再来');
});

test('R1 P1-1: writeTextValueOnNode never overwrites object `data` on real UINode and handles getter-only / writable descriptors safely', async (t) => {
  const real = await loadRealTyporaModules();
  if (!real) return t.skip('typora-wt-audit not present');
  const { UINode } = real.tree;

  const host = new UINode('div');
  const tn = new UINode('#text');
  tn._text = '旧';
  tn.data = { stateFlag: 7 };
  if ('text' in tn) tn.text = '旧';
  host._children.push(tn);
  tn.parentElement = host;

  const bridge = makeInnerHTMLInterceptor({
    reconcileFn: () => ({ ops: [] }),
    adapter: { UINodeClass: UINode },
  });
  bridge(host, '新文本');

  assert.equal(tn._text, '新文本');
  assert.equal(tn.textContent, '新文本');
  assert.equal(typeof tn.data, 'object', 'UINode object data map must never be overwritten by a string');
  assert.equal(tn.data.stateFlag, 7);
  assert.equal(host.textContent, '新文本');

  // Getter-only properties must never throw in strict mode.
  const frozenTextNode = { nodeType: 3, tagName: '#text', _text: 'a', data: {} };
  Object.defineProperty(frozenTextNode, 'nodeValue', { get: () => 'a', configurable: true });
  Object.defineProperty(frozenTextNode, 'textContent', { get: () => frozenTextNode._text, configurable: true });
  const host2 = { nodeType: 1, tagName: 'DIV', _children: [frozenTextNode] };
  frozenTextNode.parentElement = host2;
  const bridge2 = makeInnerHTMLInterceptor({ reconcileFn: () => ({ ops: [] }) });
  const r = bridge2(host2, 'b');
  assert.equal(r.handled, true);
  assert.equal(frozenTextNode._text, 'b');
  assert.equal(frozenTextNode.textContent, 'b');
});

test('R1 P1-1: real UINode subclass / minified constructor name on detached host feeds buildRequest the new text (never stale .text)', async (t) => {
  const real = await loadRealTyporaModules();
  if (!real) return t.skip('typora-wt-audit not present');
  const { UINode } = real.tree;
  const { buildRequest } = real.rb;

  class RenamedNodeCtor extends UINode {}
  assert.notEqual(RenamedNodeCtor.name, 'UINode');

  for (const makeHost of [
    () => { const h = new RenamedNodeCtor('div'); h.constructor = RenamedNodeCtor; return h; },
    () => { const h = new UINode('div'); Object.defineProperty(h, 'constructor', { value: RenamedNodeCtor, configurable: true }); return h; },
  ]) {
    const host = makeHost();
    assert.equal(host._ownerDocument || null, null);
    const span = new UINode('span');
    span._text = '';
    host._children.push(span);
    span.parentElement = host;

    const bridge = makeInnerHTMLInterceptor({ reconcileFn: () => ({ ops: [] }) });
    const r1 = bridge(host, '开');
    assert.equal(r1.handled, true);
    assert.equal(r1.kind, 'textOnly');
    assert.equal(host.textContent, '开');
    const tn = host._children[0];
    assert.equal(tn.nodeType, 3);

    const r2 = bridge(host, '关');
    assert.equal(r2.kind, 'textOnly');
    assert.equal(host._children[0], tn, 'Text identity preserved between 开 and 关');
    assert.equal(tn._text, '关');
    assert.equal(host.textContent, '关');
    assert.notEqual(tn.text, '开', 'no stale `.text` left over');

    const req = buildRequest(host, { width: 200, height: 50, dpr: 1 }, { shallow: false });
    assert.ok(req.nodes.length > 0);
    assert.equal(req.nodes[0].text, '关', 'real rust-backend buildRequest must emit new text, never stale 开');
  }
});

test('R1 P1-1: empty mock host domWriteCount matches exact tracked attach + text field writes without double counting', () => {
  const ops = [];
  const kids = [];
  const host = {
    nodeType: 1,
    tagName: 'DIV',
    _text: '',
    _children: new Proxy(kids, {
      get(target, prop, receiver) {
        if (prop === 'push') return (...items) => { ops.push(['push', items.length]); return target.push(...items); };
        if (prop === 'splice') return (...args) => { ops.push(['splice']); return Array.prototype.splice.apply(target, args); };
        return Reflect.get(target, prop, receiver);
      },
      set(target, prop, value, receiver) {
        if (prop === 'length') { ops.push(['length', value]); }
        return Reflect.set(target, prop, value, receiver);
      },
    }),
  };
  const bridge = makeInnerHTMLInterceptor({ reconcileFn: () => ({ ops: [] }) });

  const rEmptyHost = bridge(host, '首段');
  assert.equal(rEmptyHost.kind, 'textOnly');
  assert.equal(host.textContent, '首段');
  assert.equal(host.childNodes.length, 1);
  // On an empty host: 0 detach + 1 child attach; creation initializes its own text internally.
  assert.equal(ops.filter((o) => o[0] === 'push' || o[0] === 'splice').length, rEmptyHost.domWriteCount);
  assert.equal(rEmptyHost.domWriteCount, 1);

  ops.length = 0;
  const rSame = bridge(host, '首段');
  assert.equal(rSame.noop, true);
  assert.equal(rSame.domWriteCount, 0);
  assert.equal(ops.length, 0, 'same-value write on empty-first host performs 0 real writes');

  ops.length = 0;
  const rChange = bridge(host, '第二段');
  assert.equal(rChange.domWriteCount, 1, 'in-place text update counts 1 text field write');
  assert.equal(ops.filter((o) => o[0] === 'push' || o[0] === 'splice').length, 0, 'no child attach/detach during in-place text update');
  assert.equal(host.textContent, '第二段');
});

test('R1 P1-2: L1 admission and onTextSlotPatch run BEFORE DOM mutation, see previousText, and hook rejection writes DOM exactly once via L2', async (t) => {
  const real = await loadRealTyporaModules();
  if (!real) return t.skip('typora-wt-audit not present');
  const { UINode, TreeMutationObserver, layoutVersion } = real.tree;
  const { painter } = real;

  for (const rejectRet of [false, { handled: false }, { tier: 2 }, { tier: 3 }]) {
    TreeMutationObserver.reset();
    const root = new UINode('div');
    const host = new UINode('div');
    root.appendChild(host);
    const tn = new UINode('#text');
    tn._text = '3';
    host.appendChild(tn);
    host.lines = [{ text: '3', start: 0, end: 1, x: 0, baseline: 12, width: 8 }];
    root.clearDirty();
    host.clearDirty();
    tn.clearDirty();
    TreeMutationObserver.takeInvalidations(root);

    const observed = [];
    let l2Calls = 0;
    const bridge = makeInnerHTMLInterceptor({
      reconcileFn: () => ({ ops: [] }),
      adapter: {
        onTextSlotPatch(el, patch) {
          observed.push({ textContentAtHookTime: el.textContent, tnTextAtHookTime: patch.textNode._text, next: patch.text, prev: patch.previousText });
          return rejectRet;
        },
        onL2SetText() { l2Calls += 1; },
      },
    });

    const res = bridge(host, '55', undefined, { canUseL1Text: () => true });
    assert.equal(res.tier, 2);
    assert.equal(res.path, 'L2SetText');
    assert.equal(res.layoutDeltaSkipped, false);
    assert.equal(observed.length, 1);
    assert.equal(observed[0].textContentAtHookTime, '3', 'hook must read previousText from element.textContent BEFORE DOM write');
    assert.equal(observed[0].tnTextAtHookTime, '3', 'hook must read previousText from textNode._text BEFORE DOM write');
    assert.equal(observed[0].next, '55');
    assert.equal(observed[0].prev, '3');
    assert.equal(l2Calls, 1, 'L2 SetText hook called exactly once on L1 rejection');
    assert.equal(tn._text, '55');
    assert.equal(host.textContent, '55');
    assert.equal(res.domWriteCount, 1, 'DOM text written once (not pre-written by L1 attempt)');
    assert.equal(host.lines[0].text, '3', 'L2 path leaves lines refresh to layout/observer pipeline as before');
    assert.equal(layoutVersion() > 0, true);
    assert.ok(painter);
  }
});

test('R1 P1-2: accepted L1 on real UINode updates text + paint dirty + lines cache with 0 layout dirty and 0 kernel/observer layout records', async (t) => {
  const real = await loadRealTyporaModules();
  if (!real) return t.skip('typora-wt-audit not present');
  const { UINode, TreeMutationObserver, layoutVersion, peekPaintSources } = real.tree;
  const { isDirty } = real.painter;
  const { buildRequest } = real.rb;

  TreeMutationObserver.reset();
  const root = new UINode('div');
  const host = new UINode('div');
  root.appendChild(host);
  const tn = new UINode('#text');
  tn._text = '3';
  host.appendChild(tn);
  host.lines = [{ text: '3', start: 0, end: 1, x: 0, baseline: 12, width: 8 }];
  host._computed = { color: 'rgb(1,2,3)' };
  root.clearDirty();
  host.clearDirty();
  tn.clearDirty();
  takePaintSourcesDrain(real.tree);
  TreeMutationObserver.takeInvalidations(root);

  const lvBefore = layoutVersion();
  let l2Calls = 0;
  let hookObservedTextContent = null;
  const bridge = makeInnerHTMLInterceptor({
    reconcileFn: () => ({ ops: [] }),
    adapter: {
      onTextSlotPatch(el, patch) {
        hookObservedTextContent = el.textContent;
        assert.equal(patch.previousText, '3');
        assert.equal(patch.text, '55');
      },
      onL2SetText() { l2Calls += 1; },
      markParentDirty() { throw new Error('L1 must not call markParentDirty'); },
      markDirtyAggregate() { throw new Error('L1 must not call layout markDirtyAggregate'); },
    },
  });

  const res = bridge(host, '55', undefined, { canUseL1Text: () => true });
  assert.equal(res.tier, 1);
  assert.equal(res.path, 'L1TextSlot');
  assert.equal(res.layoutDeltaSkipped, true);
  assert.equal(res.kernelStepCalls, 0);
  assert.equal(res.layoutDeltaCalls, 0);
  assert.equal(res.dirtyMarks, 0);
  assert.equal(res.structureChanged, false);
  assert.equal(l2Calls, 0);
  assert.equal(hookObservedTextContent, '3', 'hook saw previous DOM text before write');

  assert.equal(tn._text, '55');
  assert.equal(host.textContent, '55');
  assert.equal(isDirty(root), true, 'painter.isDirty(root) must be true so boot.js frame loop repaints');
  assert.equal(root.dirty.paint, true);
  assert.equal(root.dirty.layout, false, 'L1 must not set root.dirty.layout');
  assert.equal(host.dirty.layout, false, 'L1 must not set host.dirty.layout');
  assert.equal(layoutVersion(), lvBefore, 'LAYOUT_VERSION must not increment on L1 paint-only update');
  assert.equal(host.lines.length, 1);
  assert.equal(host.lines[0].text, '55', 'host.lines[0].text must not retain old text 3');
  assert.notEqual(host.lines[0].text, '3');
  assert.equal(host.lines[0].end, 2);
  assert.equal(host.lines[0].x, 0, 'line geometry x preserved');
  assert.equal(host.lines[0].baseline, 12, 'line geometry baseline preserved');
  assert.equal(host._computed, null, 'stale _computed cleared');
  assert.equal(host._paintTextSource, true, '_paintTextSource set AFTER markDirty so scene takes text-only refresh path');
  assert.ok(peekPaintSources().includes(host), 'host registered in PAINT_SOURCES');
  assert.equal(TreeMutationObserver.peekInvalidations(root).length, 0, 'no TreeMutationObserver records left pending to trigger boot.js pendingObserverInvalidations() layout');

  // Also verify hooks returning `{ tier: 1, domUpdated: true }` don't cause a redundant DOM text write.
  root.clearDirty();
  host.clearDirty();
  tn.clearDirty();
  host.lines = [{ text: '55', start: 0, end: 2, x: 0, baseline: 12, width: 8 }];
  const bridgeSelfDom = makeInnerHTMLInterceptor({
    reconcileFn: () => ({ ops: [] }),
    adapter: {
      onTextSlotPatch(el, p) {
        p.textNode._text = p.text;
        return { tier: 1, domUpdated: true };
      },
    },
  });
  const rSelf = bridgeSelfDom(host, '77', undefined, { canUseL1Text: true });
  assert.equal(rSelf.tier, 1);
  assert.equal(rSelf.domWriteCount, 0, 'bridge skips redundant DOM text write when hook reports domUpdated: true');
  assert.equal(tn._text, '77');
  assert.equal(host.textContent, '77');
  assert.equal(isDirty(root), true);
  assert.equal(host.lines[0].text, '77');
  assert.equal(host.dirty.layout, false);

  const req = buildRequest(host, { width: 100, height: 30, dpr: 1 }, { shallow: false });
  assert.equal(req.nodes[0].text, '77');
});

function takePaintSourcesDrain(tree) {
  if (typeof tree.takePaintSources === 'function') tree.takePaintSources();
}

test('R1 P1-2: onTextSlotPatch throwing TypeError("runtime: unknown slot") falls back cleanly to L2 with full DOM update, state and notifications', async (t) => {
  const real = await loadRealTyporaModules();
  if (!real) return t.skip('typora-wt-audit not present');
  const { UINode, TreeMutationObserver } = real.tree;

  const root = new UINode('div');
  const host = new UINode('div');
  root.appendChild(host);
  const tn = new UINode('#text');
  tn._text = 'a';
  host.appendChild(tn);
  root.clearDirty();
  host.clearDirty();
  TreeMutationObserver.reset();

  let l2Calls = 0;
  let l2Info = null;
  const bridge = makeInnerHTMLInterceptor({
    reconcileFn: () => ({ ops: [] }),
    adapter: {
      onTextSlotPatch() {
        throw new TypeError('runtime: unknown slot bad-slot');
      },
      onL2SetText(el, info) {
        l2Calls += 1;
        l2Info = info;
        assert.equal(el.textContent, 'a', 'L2 hook sees DOM already updated to next? verify via info and final DOM');
      },
    },
  });
  // Note: bridge applies DOM text before invoking L2 hooks and commitReconcileOutcome on the L2 path.
  const res = bridge(host, 'b', undefined, { canUseL1Text: () => true, slotName: 'bad-slot' });

  assert.equal(res.handled, true);
  assert.equal(res.tier, 2);
  assert.equal(res.path, 'L2SetText');
  assert.equal(res.layoutDeltaSkipped, false);
  assert.ok(res.l1Error && res.l1Error.includes('unknown slot'), 'l1Error surfaced in result');
  assert.equal(l2Calls, 1, 'fallback L2 hook called exactly once');
  assert.equal(l2Info.text, 'b');
  assert.equal(l2Info.previousText, 'a');
  assert.equal(tn._text, 'b', 'DOM updated through L2 path, never left half-committed');
  assert.equal(host.textContent, 'b');
  assert.notEqual(bridge.stateOf(host), null, 'INTERCEPTOR_STATE committed');
  assert.equal(bridge.stateOf(host).text, 'b');
  assert.equal(res.dirtyMarks, 1, 'normal L2 dirty/commit notification emitted');
});

test('R1 P2-1: replacing a single Text child that carries `_listeners` reports structureChanged=true, identitySequenceUnchanged=false and structure records', () => {
  const miniHost = { nodeType: 1, tagName: 'DIV', _text: '', _children: [], dirty: { layout: false, paint: false } };
  const tn = {
    nodeType: 3,
    tagName: '#TEXT',
    _text: '监听器文本',
    text: '监听器文本',
    _children: [],
    parentElement: miniHost,
    parentNode: miniHost,
    _listeners: new Map([['custom', new Set()]]),
  };
  Object.defineProperty(tn, 'textContent', { get() { return this._text; }, set(v) { this._text = v; } });
  miniHost._children.push(tn);
  miniHost.textContent = '监听器文本';

  const pushed = [];
  const bridge = makeInnerHTMLInterceptor({
    reconcileFn: () => ({ ops: [] }),
    adapter: {
      pushTreeMutation: (kind, target, details) => pushed.push({ kind, target, details }),
      markParentDirty: (el) => { el.dirty.layout = true; },
    },
  });

  const res = bridge(miniHost, '替换后');
  assert.equal(res.kind, 'textOnly');
  assert.equal(res.handled, true);
  assert.equal(res.structureChanged, true, 'identity sequence changed when listener Text node is replaced');
  assert.equal(res.identitySequenceUnchanged, false);
  assert.equal(miniHost._children.length, 1);
  assert.notEqual(miniHost._children[0], tn);
  assert.equal(tn.parentElement, null);
  assert.equal(tn.parentNode, null);
  assert.equal(miniHost.textContent, '替换后');
  assert.ok(res.structureRecordsSent >= 1, 'structure notifications emitted for identity change');
  assert.ok(pushed.some((p) => p.kind === 'structure'));
  const rebuild = pushed.filter((p) => p.kind === 'structure' && p.details.op === 'rebuild');
  assert.ok(rebuild.length >= 1);
});

test('R1 P2-2: `::before` and `::after` pseudo order is preserved (`::before`, Text, `::after`) on create, replace and after emptyClear', () => {
  const makePseudoHost = () => {
    const host = { nodeType: 1, tagName: 'DIV', _text: '', _children: [], dirty: { layout: false, paint: false } };
    const before = { nodeType: 1, tagName: '#text', nodeName: '#text', _text: 'B', _pseudo: '::before', parentElement: host, parentNode: host };
    const after = { nodeType: 1, tagName: 'SPAN', _text: 'A', _pseudo: '::after', parentElement: host, parentNode: host };
    before.textContent = 'B';
    after.textContent = 'A';
    host._children.push(before, after);
    return { host, before, after };
  };

  const orderLabels = (host) => host._children.map((c) => c._pseudo || (c._text !== undefined ? c._text : c.textContent));

  {
    const { host } = makePseudoHost();
    const bridge = makeInnerHTMLInterceptor({ reconcileFn: () => ({ ops: [] }) });
    bridge(host, 'MAIN');
    assert.deepEqual(orderLabels(host), ['::before', 'MAIN', '::after']);
  }

  {
    const { host, before, after } = makePseudoHost();
    const bridge = makeInnerHTMLInterceptor({ reconcileFn: () => ({ ops: [] }) });
    bridge(host, '');
    assert.equal(host._children.length, 2, 'emptyClear keeps _pseudo nodes and removes only real DOM children');
    assert.equal(host._children[0], before);
    assert.equal(host._children[1], after);
    bridge(host, 'AGAIN');
    assert.deepEqual(orderLabels(host), ['::before', 'AGAIN', '::after']);
  }

  {
    const { host } = makePseudoHost();
    const bridge = makeInnerHTMLInterceptor({ reconcileFn: () => ({ ops: [] }) });
    bridge(host, '一');
    bridge(host, '二');
    assert.deepEqual(orderLabels(host), ['::before', '二', '::after'], 'in-place update with pseudo siblings keeps position between ::before and ::after');
  }
});

test('R1 P1-1 / P1-2 combined: detached real UINode with empty children and renamed subclass runs 0->text->text (L1) -> buildRequest sees latest text each step', async (t) => {
  const real = await loadRealTyporaModules();
  if (!real) return t.skip('typora-wt-audit not present');
  const { UINode, TreeMutationObserver, layoutVersion } = real.tree;
  const { isDirty } = real.painter;
  const { buildRequest } = real.rb;

  class MinifiedName extends UINode {}
  const host = new MinifiedName('div');
  const root = new UINode('div');
  root.appendChild(host);
  host._children.length = 0;
  root.clearDirty();
  host.clearDirty();
  TreeMutationObserver.reset();

  const bridge = makeInnerHTMLInterceptor({
    reconcileFn: () => ({ ops: [] }),
    adapter: { onTextSlotPatch() {} },
  });

  const r1 = bridge(host, '3', undefined, { canUseL1Text: true });
  assert.equal(r1.kind, 'textOnly');
  assert.equal(host._children.length, 1);
  assert.equal(host.textContent, '3');
  assert.equal(host._children[0] instanceof UINode, true, 'created Text node is a real UINode instance');
  assert.equal(buildRequest(host, { width: 100, height: 30 }, { shallow: false }).nodes[0].text, '3');

  root.clearDirty();
  host.clearDirty();
  const lvBefore = layoutVersion();
  const r2 = bridge(host, '55', undefined, { canUseL1Text: true });
  assert.equal(r2.tier, 1);
  assert.equal(r2.path, 'L1TextSlot');
  assert.equal(host.textContent, '55');
  assert.equal(host._children[0], r1.textNode, 'same real UINode Text node updated in place');
  assert.equal(isDirty(root), true);
  assert.equal(root.dirty.layout, false);
  assert.equal(host.dirty.layout, false);
  assert.equal(layoutVersion(), lvBefore, 'layout version untouched on L1');
  assert.equal(buildRequest(host, { width: 100, height: 30 }, { shallow: false }).nodes[0].text, '55');
});

test('R1 P1-1: generic text node with own .text property keeps .text synced across in-place updates', () => {
  const tn = { nodeType: 3, tagName: '#text', _text: '旧', text: '旧', _children: [], parentElement: null, parentNode: null };
  const host = { nodeType: 1, tagName: 'DIV', _children: [tn], _text: '' };
  tn.parentElement = host;
  const bridge = makeInnerHTMLInterceptor({ reconcileFn: () => ({ ops: [] }) });
  bridge(host, '新');
  assert.equal(host._children[0], tn);
  assert.equal(tn._text, '新');
  assert.equal(tn.text, '新');
  assert.equal(tn.textContent, '新');
});

test('R1 P1-2: throwing canUseL1Text predicate falls back to normal L2 path with complete state', () => {
  const host = { nodeType: 1, tagName: 'DIV', _children: [], _text: '' };
  const tn = { nodeType: 3, tagName: '#text', _text: '甲', _children: [] };
  host._children.push(tn);
  tn.parentElement = host;
  const bridge = makeInnerHTMLInterceptor({ reconcileFn: () => ({ ops: [] }) });
  const res = bridge(host, '乙', undefined, { canUseL1Text: () => { throw new Error('predicate exploded'); } });
  assert.equal(res.tier, 2);
  assert.equal(res.path, 'L2SetText');
  assert.equal(res.tier, 2);
  assert.equal(host.textContent, '乙');
  assert.equal(tn._text, '乙');
  assert.notEqual(bridge.stateOf(host), null);
});

test('R1 P1-1: native-like CharacterData text node (string data + writable nodeValue/textContent setters) syncs cleanly', () => {
  const state = { text: 'x' };
  const tn = {
    nodeType: 3,
    tagName: '#text',
    get data() { return state.text; },
    set data(v) { state.text = String(v); },
    get nodeValue() { return state.text; },
    set nodeValue(v) { state.text = String(v); },
    get textContent() { return state.text; },
    set textContent(v) { state.text = String(v); },
    parentElement: null,
    parentNode: null,
  };
  const host = { nodeType: 1, tagName: 'DIV', _children: [tn] };
  tn.parentElement = host;
  const bridge = makeInnerHTMLInterceptor({ reconcileFn: () => ({ ops: [] }) });
  bridge(host, 'y');
  assert.equal(state.text, 'y');
  assert.equal(tn.data, 'y');
  assert.equal(tn.nodeValue, 'y');
  assert.equal(tn.textContent, 'y');
  assert.equal(host.textContent, 'y');
});
