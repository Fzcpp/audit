import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { createDocumentSync } from '../../src/air-web-boot/doc-sync.mjs';
import { buildAssemblyHtml } from '../../src/air-web-boot/resources.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { compileCssTextsToRules } from '../../src/air-assembly/css-text.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { DISPLAY, STYLE_U32, readStyleU32 } from '../../src/air-contracts/style-contract.mjs';
import {
  createFakeEnv,
  createMockGL2,
  readFontShaperWasm,
  buildTestTtf,
  createRecordingEvaluator,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const VP = Object.freeze({ width: 800, height: 600 });

function createDirectSync(css, bodyHtml) {
  const html = `<html><head><style>${css}</style></head><body>${bodyHtml}</body></html>`;
  const live = buildDocumentFromHtml(html);
  const info = buildAssemblyHtml(live, css);
  const asm = buildDocumentFromHtml(info.html);
  const resolver = new StyleResolver();
  resolver.setRules(compileCssTextsToRules([css]).rules);
  const sync = createDocumentSync({ liveDoc: live, assemblyDoc: asm });
  sync.pairAll();
  sync.syncWholeTree();
  sync.attachResolver(resolver);
  resolver.resolveTree(asm, { viewport: VP });
  sync.markStylesResolved();
  return { live, asm, resolver, sync };
}

function drainLive(live) {
  live.flushDirtyBatch({ notify: false });
}

function applyMutationRecords(sync, resolver, records) {
  const out = sync.syncBatch(records);
  if (out.records.length > 0) resolver.resolveDirty(out.records, { viewport: VP });
  sync.markStylesResolved();
  return out;
}

function flushAndResolve(sync, resolver) {
  const flushed = sync.flushLiveDirty();
  if (flushed.records.length > 0) resolver.resolveDirty(flushed.records, { viewport: VP });
  sync.markStylesResolved();
  return flushed;
}

function displayed(resolver, asmNode) {
  const record = resolver.resolveNode(asmNode, { viewport: VP });
  assert.ok(record, 'assembly node must resolve a StyleRecord');
  return readStyleU32(record, STYLE_U32.DISPLAY);
}

function recordMaskFor(records, node) {
  const hit = records.find((record) => record && record.node === node);
  return hit ? hit.mask : null;
}

function attributeMutationRecord(target, attributeName, oldValue = null) {
  return {
    type: 'attributes',
    target,
    attributeName,
    attributeNamespace: null,
    oldValue,
    addedNodes: [],
    removedNodes: [],
    previousSibling: null,
    nextSibling: null,
  };
}

function characterDataMutationRecord(target, oldValue = null) {
  return {
    type: 'characterData',
    target,
    attributeName: null,
    attributeNamespace: null,
    oldValue,
    addedNodes: [],
    removedNodes: [],
    previousSibling: null,
    nextSibling: null,
  };
}

function childListMutationRecord(target, addedNodes = [], removedNodes = [], previousSibling = null, nextSibling = null) {
  return {
    type: 'childList',
    target,
    attributeName: null,
    attributeNamespace: null,
    oldValue: null,
    addedNodes,
    removedNodes,
    previousSibling,
    nextSibling,
  };
}

test('M1270 doc-sync: hidden attribute MutationObserver records toggle display none <-> block in both directions', () => {
  const css = '[hidden] { display: none !important; } .screen { display: block; width: 140px; height: 32px; }';
  const { live, resolver, sync } = createDirectSync(css, '<div id="screen" class="screen"><span id="label">lobby</span></div>');
  const screen = live.getElementById('screen');
  const asmScreen = sync.resolveAssemblyNode(screen);
  assert.equal(displayed(resolver, asmScreen), DISPLAY.BLOCK);
  assert.equal(asmScreen.hasAttribute('hidden'), false);
  assert.equal(asmScreen._hidden, false);

  screen.setAttribute('hidden', '');
  drainLive(live);
  const setOut = applyMutationRecords(sync, resolver, [attributeMutationRecord(screen, 'hidden')]);
  assert.equal(setOut.synced, 1, 'attributes MutationRecord must be consumed by syncBatch');
  assert.equal(asmScreen.getAttribute('hidden'), '', 'assembly mirror carries hidden=""');
  assert.equal(asmScreen.hasAttribute('hidden'), true);
  assert.equal(asmScreen._hidden, true, 'reflected _hidden mirrors setAttribute(hidden)');
  assert.ok((recordMaskFor(setOut.records, asmScreen) & DIRTY.ATTR) !== 0, 'hidden change forwards an ATTR dirty record');
  assert.equal(displayed(resolver, asmScreen), DISPLAY.NONE, 'display:none while hidden');

  screen.removeAttribute('hidden');
  drainLive(live);
  const removeOut = applyMutationRecords(sync, resolver, [attributeMutationRecord(screen, 'hidden', '')]);
  assert.equal(removeOut.synced, 1, 'attributes MutationRecord must be consumed on removal too');
  assert.equal(asmScreen.hasAttribute('hidden'), false, 'hidden attribute removed from assembly mirror');
  assert.equal(asmScreen.getAttribute('hidden'), null);
  assert.equal(asmScreen._hidden, false, 'reflected _hidden clears on removeAttribute(hidden)');
  assert.ok((recordMaskFor(removeOut.records, asmScreen) & DIRTY.ATTR) !== 0);
  assert.equal(displayed(resolver, asmScreen), DISPLAY.BLOCK, 'display restored after removeAttribute(hidden)');

  for (let i = 0; i < 3; i += 1) {
    screen.setAttribute('hidden', '');
    drainLive(live);
    applyMutationRecords(sync, resolver, [attributeMutationRecord(screen, 'hidden')]);
    assert.equal(displayed(resolver, asmScreen), DISPLAY.NONE, `cycle ${i}: hiding again works`);
    screen.removeAttribute('hidden');
    drainLive(live);
    applyMutationRecords(sync, resolver, [attributeMutationRecord(screen, 'hidden', '')]);
    assert.equal(displayed(resolver, asmScreen), DISPLAY.BLOCK, `cycle ${i}: unhide is not stuck hidden`);
  }
});

test('M1270 doc-sync: hidden attribute and hidden IDL toggles via live dirty batches update both directions', () => {
  const css = '[hidden] { display: none !important; } .screen { display: block; }';
  const { live, resolver, sync } = createDirectSync(css, '<div id="screen" class="screen">lobby</div>');
  const screen = live.getElementById('screen');
  const asmScreen = sync.resolveAssemblyNode(screen);
  assert.equal(displayed(resolver, asmScreen), DISPLAY.BLOCK);

  screen.setAttribute('hidden', '');
  flushAndResolve(sync, resolver);
  assert.equal(asmScreen._hidden, true);
  assert.equal(asmScreen.getAttribute('hidden'), '');
  assert.equal(displayed(resolver, asmScreen), DISPLAY.NONE);

  screen.removeAttribute('hidden');
  flushAndResolve(sync, resolver);
  assert.equal(asmScreen._hidden, false);
  assert.equal(asmScreen.getAttribute('hidden'), null);
  assert.equal(displayed(resolver, asmScreen), DISPLAY.BLOCK);

  screen.hidden = true;
  flushAndResolve(sync, resolver);
  assert.equal(asmScreen._hidden, true);
  assert.equal(asmScreen.getAttribute('hidden'), '');
  assert.equal(displayed(resolver, asmScreen), DISPLAY.NONE);

  screen.hidden = false;
  flushAndResolve(sync, resolver);
  assert.equal(asmScreen._hidden, false);
  assert.equal(asmScreen.getAttribute('hidden'), null);
  assert.equal(displayed(resolver, asmScreen), DISPLAY.BLOCK);
});

test('M1270 doc-sync: class attribute replacement removes stale tokens instead of appending', () => {
  const css = '[hidden] { display: none !important; } .screen { display: flex; } .screen.hidden { display: none; }';
  const { live, resolver, sync } = createDirectSync(css, '<div id="screen" class="screen"><span id="label">lobby</span></div>');
  const screen = live.getElementById('screen');
  const asmScreen = sync.resolveAssemblyNode(screen);
  assert.equal(displayed(resolver, asmScreen), DISPLAY.FLEX);
  assert.equal(asmScreen.className, 'screen');

  screen.setAttribute('class', 'screen hidden');
  drainLive(live);
  const hideOut = applyMutationRecords(sync, resolver, [attributeMutationRecord(screen, 'class', 'screen')]);
  assert.equal(hideOut.synced, 1, 'class MutationRecord consumed');
  assert.equal(asmScreen.className, 'screen hidden');
  assert.deepEqual(asmScreen._cls, ['screen', 'hidden']);
  assert.equal(asmScreen.classList.length, 2);
  assert.equal(asmScreen.classList.contains('hidden'), true);
  assert.equal(asmScreen.getAttribute('class'), 'screen hidden');
  assert.ok((recordMaskFor(hideOut.records, asmScreen) & DIRTY.CLASS) !== 0, 'class MutationRecord marks CLASS dirty');
  assert.equal(displayed(resolver, asmScreen), DISPLAY.NONE);

  screen.setAttribute('class', 'screen');
  drainLive(live);
  const showOut = applyMutationRecords(sync, resolver, [attributeMutationRecord(screen, 'class', 'screen hidden')]);
  assert.equal(showOut.synced, 1);
  assert.equal(asmScreen.className, 'screen', 'latest class string replaces previous tokens');
  assert.deepEqual(asmScreen._cls, ['screen'], 'stale hidden token removed, not appended');
  assert.equal(asmScreen.classList.length, 1);
  assert.equal(asmScreen.classList.contains('hidden'), false);
  assert.equal(asmScreen.getAttribute('class'), 'screen');
  assert.ok((recordMaskFor(showOut.records, asmScreen) & DIRTY.CLASS) !== 0);
  assert.equal(displayed(resolver, asmScreen), DISPLAY.FLEX);

  for (let i = 0; i < 4; i += 1) {
    screen.setAttribute('class', 'screen hidden');
    drainLive(live);
    applyMutationRecords(sync, resolver, [attributeMutationRecord(screen, 'class', 'screen')]);
    assert.deepEqual(asmScreen._cls, ['screen', 'hidden'], `cycle ${i}: class list exact after hide`);
    assert.equal(asmScreen.className, 'screen hidden');
    screen.setAttribute('class', 'screen');
    drainLive(live);
    applyMutationRecords(sync, resolver, [attributeMutationRecord(screen, 'class', 'screen hidden')]);
    assert.deepEqual(asmScreen._cls, ['screen'], `cycle ${i}: class list exact after show (no accumulation)`);
    assert.equal(displayed(resolver, asmScreen), DISPLAY.FLEX);
  }

  screen.classList.add('hidden');
  drainLive(live);
  applyMutationRecords(sync, resolver, [attributeMutationRecord(screen, 'class', 'screen')]);
  assert.deepEqual(asmScreen._cls, ['screen', 'hidden']);
  screen.classList.remove('hidden');
  drainLive(live);
  applyMutationRecords(sync, resolver, [attributeMutationRecord(screen, 'class', 'screen hidden')]);
  assert.deepEqual(asmScreen._cls, ['screen']);
  assert.equal(displayed(resolver, asmScreen), DISPLAY.FLEX);
});

test('M1270 doc-sync: style attribute replacement replaces inline entries instead of merging old keys', () => {
  const css = '.screen { display: flex; color: #ff0000; }';
  const { live, resolver, sync } = createDirectSync(css, '<div id="screen" class="screen">lobby</div>');
  const screen = live.getElementById('screen');
  const asmScreen = sync.resolveAssemblyNode(screen);
  assert.equal(displayed(resolver, asmScreen), DISPLAY.FLEX);
  assert.deepEqual(asmScreen._styleDecl._entriesArray(), []);

  const steps = [
    { cssText: 'display: none', entries: [['display', 'none', '']], display: DISPLAY.NONE, old: null, absent: 'color' },
    { cssText: 'display: block', entries: [['display', 'block', '']], display: DISPLAY.BLOCK, old: 'display: none', absent: 'color' },
    { cssText: 'display: none', entries: [['display', 'none', '']], display: DISPLAY.NONE, old: 'display: block', absent: 'color' },
    { cssText: 'color: red', entries: [['color', 'red', '']], display: DISPLAY.FLEX, old: 'display: none', absent: 'display' },
    { cssText: 'display: block', entries: [['display', 'block', '']], display: DISPLAY.BLOCK, old: 'color: red', absent: 'color' },
  ];
  for (const step of steps) {
    screen.setAttribute('style', step.cssText);
    drainLive(live);
    const out = applyMutationRecords(sync, resolver, [attributeMutationRecord(screen, 'style', step.old)]);
    assert.equal(out.synced, 1, `style record synced for ${step.cssText}`);
    assert.equal(asmScreen.getAttribute('style'), step.cssText, `attribute mirrors latest style string only (${step.cssText})`);
    assert.deepEqual(asmScreen._styleDecl._entriesArray(), step.entries, `asm inline entries exactly match latest style (${step.cssText})`);
    assert.deepEqual(asmScreen._styleDecl._entriesArray(), screen._styleDecl._entriesArray());
    assert.equal(asmScreen._styleDecl.getPropertyValue(step.absent), '', `no leftover ${step.absent} key after style replaced with ${step.cssText}`);
    assert.ok((recordMaskFor(out.records, asmScreen) & DIRTY.STYLE) !== 0, `style record marks STYLE dirty (${step.cssText})`);
    assert.equal(displayed(resolver, asmScreen), step.display, `display reflects ${step.cssText}`);
  }

  screen.removeAttribute('style');
  drainLive(live);
  const cleared = applyMutationRecords(sync, resolver, [attributeMutationRecord(screen, 'style', 'display: block')]);
  assert.equal(cleared.synced, 1);
  assert.equal(asmScreen.getAttribute('style'), null);
  assert.equal(asmScreen._styleDecl.cssText, '');
  assert.deepEqual(asmScreen._styleDecl._entriesArray(), []);
  assert.equal(displayed(resolver, asmScreen), DISPLAY.FLEX, 'stylesheet display restored after clearing style');
});

test('M1270 doc-sync: style.display and style.cssText changes sync latest inline declarations without leftovers', () => {
  const css = '.screen { display: flex; }';
  const { live, resolver, sync } = createDirectSync(css, '<div id="screen" class="screen">lobby</div>');
  const screen = live.getElementById('screen');
  const asmScreen = sync.resolveAssemblyNode(screen);
  assert.equal(displayed(resolver, asmScreen), DISPLAY.FLEX);

  screen.style.display = 'none';
  drainLive(live);
  applyMutationRecords(sync, resolver, [attributeMutationRecord(screen, 'style', '')]);
  assert.deepEqual(asmScreen._styleDecl._entriesArray(), [['display', 'none', '']]);
  assert.equal(displayed(resolver, asmScreen), DISPLAY.NONE);

  screen.style.display = 'block';
  drainLive(live);
  applyMutationRecords(sync, resolver, [attributeMutationRecord(screen, 'style', 'display: none')]);
  assert.deepEqual(asmScreen._styleDecl._entriesArray(), [['display', 'block', '']]);
  assert.equal(displayed(resolver, asmScreen), DISPLAY.BLOCK);

  screen.style.cssText = 'display: none; color: red';
  drainLive(live);
  applyMutationRecords(sync, resolver, [attributeMutationRecord(screen, 'style', 'display: block')]);
  assert.deepEqual(asmScreen._styleDecl._entriesArray(), [['display', 'none', ''], ['color', 'red', '']]);
  assert.equal(displayed(resolver, asmScreen), DISPLAY.NONE);

  screen.style.cssText = 'color: red';
  drainLive(live);
  applyMutationRecords(sync, resolver, [attributeMutationRecord(screen, 'style', 'display: none; color: red')]);
  assert.deepEqual(asmScreen._styleDecl._entriesArray(), [['color', 'red', '']], 'cssText replacement drops display key');
  assert.equal(asmScreen._styleDecl.getPropertyValue('display'), '');
  assert.equal(displayed(resolver, asmScreen), DISPLAY.FLEX);

  screen.style.cssText = '';
  drainLive(live);
  applyMutationRecords(sync, resolver, [attributeMutationRecord(screen, 'style', 'color: red')]);
  assert.deepEqual(asmScreen._styleDecl._entriesArray(), []);
  assert.equal(asmScreen.getAttribute('style'), null);
  assert.equal(displayed(resolver, asmScreen), DISPLAY.FLEX);

  screen.setAttribute('style', 'display: none');
  flushAndResolve(sync, resolver);
  assert.equal(displayed(resolver, asmScreen), DISPLAY.NONE);
  screen.removeAttribute('style');
  flushAndResolve(sync, resolver);
  assert.deepEqual(asmScreen._styleDecl._entriesArray(), []);
  assert.equal(displayed(resolver, asmScreen), DISPLAY.FLEX);
});

test('M1270 doc-sync: characterData and childList MutationObserver records propagate text changes into synced text nodes', () => {
  const { live, resolver, sync } = createDirectSync('', '<div id="msg">hello</div><div id="swap">old</div>');
  const msg = live.getElementById('msg');
  const asmMsg = sync.resolveAssemblyNode(msg);
  const textNode = msg.firstChild;
  const asmText = asmMsg.childNodes[0];
  assert.equal(asmText.data, 'hello');

  textNode.data = 'updated';
  drainLive(live);
  const c1 = applyMutationRecords(sync, resolver, [characterDataMutationRecord(textNode, 'hello')]);
  assert.equal(c1.synced, 1, 'characterData MutationRecord consumed');
  assert.equal(asmText.data, 'updated');
  assert.equal(asmText._data, 'updated');
  assert.equal(asmText.textContent, 'updated');
  assert.equal(asmMsg.textContent, 'updated');
  const textMask = recordMaskFor(c1.records, asmText);
  assert.ok((textMask & DIRTY.TEXT) !== 0, 'characterData change forwards a TEXT dirty record');
  assert.ok((recordMaskFor(c1.records, asmMsg) & DIRTY.STYLE) !== 0, 'text change marks the parent STYLE dirty');

  textNode.nodeValue = 'via nodeValue';
  drainLive(live);
  const c2 = applyMutationRecords(sync, resolver, [characterDataMutationRecord(textNode, 'updated')]);
  assert.equal(c2.synced, 1);
  assert.equal(asmText.data, 'via nodeValue');
  assert.equal(asmMsg.textContent, 'via nodeValue');

  const oldText = msg.firstChild;
  msg.textContent = 'replaced';
  const newText = msg.firstChild;
  assert.notEqual(newText, oldText);
  drainLive(live);
  const ch = applyMutationRecords(sync, resolver, [childListMutationRecord(msg, [newText], [oldText])]);
  assert.equal(ch.synced, 1, 'childList MutationRecord consumed');
  assert.equal(asmMsg.childNodes.length, 1, 'replaced child list mirrors exactly one text node');
  assert.equal(asmMsg.textContent, 'replaced', 'new text replaces stale old text');
  assert.equal(asmMsg.childNodes[0].data, 'replaced');
  assert.equal(asmMsg.childNodes[0], asmText, 'asm text mirror identity preserved across element textContent replacement');
  assert.equal(asmText.data, 'replaced');

  const fresh = live.createTextNode('fresh');
  msg.replaceChildren(fresh);
  drainLive(live);
  const ch2 = applyMutationRecords(sync, resolver, [childListMutationRecord(msg, [fresh], [newText])]);
  assert.equal(ch2.synced, 1);
  assert.equal(asmMsg.childNodes.length, 1);
  assert.equal(asmMsg.childNodes[0].data, 'fresh');
  assert.equal(asmMsg.textContent, 'fresh');

  const swap = live.getElementById('swap');
  const asmSwap = sync.resolveAssemblyNode(swap);
  swap.removeChild(swap.firstChild);
  drainLive(live);
  const ch3 = applyMutationRecords(sync, resolver, [childListMutationRecord(swap, [], [asmSwap.childNodes[0]])]);
  assert.equal(ch3.synced, 1);
  assert.equal(asmSwap.childNodes.length, 0, 'removed text child detaches from assembly mirror');
  assert.equal(asmSwap.textContent, '');
});

test('M1270 doc-sync: mixed MutationObserver batch updates hidden/class/style/text together and ignores malformed records safely', () => {
  const css = '[hidden] { display: none !important; } .screen { display: flex; } .screen.hidden { display: none; }';
  const { live, resolver, sync } = createDirectSync(css, '<div id="screen" class="screen"><span id="label">lobby</span></div>');
  const screen = live.getElementById('screen');
  const label = live.getElementById('label');
  const asmScreen = sync.resolveAssemblyNode(screen);
  const asmLabel = sync.resolveAssemblyNode(label);
  const textNode = label.firstChild;

  screen.setAttribute('class', 'screen hidden');
  screen.setAttribute('hidden', '');
  screen.setAttribute('style', 'color: red');
  textNode.data = 'lobby updated';
  drainLive(live);
  const out = sync.syncBatch([
    null,
    undefined,
    'bogus',
    42,
    { type: 'attributes', target: null, attributeName: 'hidden' },
    { type: 'records-unknown', target: screen },
    characterDataMutationRecord(textNode, 'lobby'),
    attributeMutationRecord(label, 'class', null),
    attributeMutationRecord(screen, 'class', 'screen'),
    attributeMutationRecord(screen, 'hidden', null),
    attributeMutationRecord(screen, 'style', null),
  ]);
  assert.equal(out.synced, 5, 'five well-formed MutationObserver records are synced; malformed entries skipped');
  assert.equal(asmScreen.className, 'screen hidden');
  assert.deepEqual(asmScreen._cls, ['screen', 'hidden']);
  assert.equal(asmScreen.hasAttribute('hidden'), true);
  assert.equal(asmScreen._hidden, true);
  assert.equal(asmScreen.getAttribute('style'), 'color: red');
  assert.deepEqual(asmScreen._styleDecl._entriesArray(), [['color', 'red', '']]);
  assert.equal(asmLabel.textContent, 'lobby updated');
  assert.equal(asmLabel.getAttribute('class'), null, 'unrelated attribute record does not invent a class');
  assert.equal(displayed(resolver, asmScreen), DISPLAY.NONE);
  resolver.resolveDirty(out.records, { viewport: VP });
  sync.markStylesResolved();

  screen.removeAttribute('class');
  screen.removeAttribute('hidden');
  screen.removeAttribute('style');
  textNode.data = 'lobby back';
  drainLive(live);
  const back = sync.syncBatch([
    attributeMutationRecord(screen, 'class', 'screen hidden'),
    attributeMutationRecord(screen, 'hidden', null),
    attributeMutationRecord(screen, 'style', 'color: red'),
    characterDataMutationRecord(textNode, 'lobby updated'),
  ]);
  assert.equal(back.synced, 4);
  assert.equal(asmScreen.className, '');
  assert.deepEqual(asmScreen._cls, []);
  assert.equal(asmScreen.hasAttribute('hidden'), false);
  assert.equal(asmScreen._hidden, false);
  assert.equal(asmScreen.getAttribute('style'), null);
  assert.deepEqual(asmScreen._styleDecl._entriesArray(), []);
  assert.equal(asmLabel.textContent, 'lobby back');
  resolver.resolveDirty(back.records, { viewport: VP });
  sync.markStylesResolved();
  assert.equal(displayed(resolver, asmScreen), DISPLAY.BLOCK, 'removing the screen class unmatches .screen flex; default block stays visible');
});

test('M1270 doc-sync boot: hidden attribute, class toggle, style attribute and text updates control layout boxes and rendered text', async () => {
  const css = [
    'body { margin: 0; }',
    '[hidden] { display: none !important; }',
    '.screen { display: block; }',
    '.screen.hidden { display: none; }',
    '#screen { font-family: TestSans; font-size: 16px; }',
  ].join('\n');
  const html = `<html><head><style>${css}</style></head><body><section id="screen" class="screen"><span id="title">lobby title</span></section></body></html>`;
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    viewport: VP,
    options: {
      html,
      mode: 'dom-ui',
      evaluator: createRecordingEvaluator().evaluate,
      fontBytes: buildTestTtf(),
      fontFamily: 'TestSans',
    },
  });
  await boot.init();
  try {
    assert.equal(boot.render(16).rendered, true);
    const screen = boot.doc.getElementById('screen');
    const title = boot.doc.getElementById('title');
    const asmScreen = () => boot.documentSync.resolveAssemblyNode(screen);
    const asmTitle = () => boot.documentSync.resolveAssemblyNode(title);
    const boxOf = (asm) => boot.runtimeHandle.runtime.getLayoutBox(asm);
    const textRuns = () => (boot.runtimeHandle.diagnostics().renderedRuns || [])
      .filter((run) => run.kind === 'text')
      .map((run) => run.text);
    assert.ok(boxOf(asmScreen()), 'screen has a layout box initially');
    assert.ok(textRuns().includes('lobby title'));

    screen.setAttribute('hidden', '');
    assert.equal(boot.render(32).rendered, true);
    assert.equal(boxOf(asmScreen()), null, 'setAttribute(hidden) removes the layout box');
    assert.equal(boxOf(asmTitle()), null, 'hidden subtree children lose layout boxes');
    assert.equal(textRuns().includes('lobby title'), false, 'hidden screen text is not painted');

    screen.removeAttribute('hidden');
    assert.equal(boot.render(48).rendered, true);
    assert.ok(boxOf(asmScreen()), 'removeAttribute(hidden) restores the layout box');
    assert.ok(textRuns().includes('lobby title'), 'screen text paints again after unhide');

    screen.setAttribute('class', 'screen hidden');
    assert.equal(boot.render(64).rendered, true);
    assert.equal(asmScreen().className, 'screen hidden');
    assert.equal(boxOf(asmScreen()), null, '.screen.hidden removes the layout box');
    assert.equal(textRuns().includes('lobby title'), false);

    screen.setAttribute('class', 'screen');
    assert.equal(boot.render(80).rendered, true);
    assert.equal(asmScreen().className, 'screen');
    assert.ok(boxOf(asmScreen()));
    assert.ok(textRuns().includes('lobby title'));

    screen.setAttribute('style', 'display: none');
    assert.equal(boot.render(96).rendered, true);
    assert.equal(boxOf(asmScreen()), null, 'inline display:none hides the screen');
    screen.setAttribute('style', 'color: red');
    assert.equal(boot.render(112).rendered, true);
    assert.ok(boxOf(asmScreen()), 'replacing inline style drops the old display:none key');
    assert.equal(asmScreen().getAttribute('style'), 'color: red');
    screen.removeAttribute('style');
    assert.equal(boot.render(128).rendered, true);
    assert.equal(asmScreen().getAttribute('style'), null);

    title.firstChild.data = 'lobby updated';
    assert.equal(boot.render(144).rendered, true);
    assert.ok(textRuns().includes('lobby updated'), 'characterData update paints new text');
    assert.equal(textRuns().includes('lobby title'), false, 'old text is not painted');
  } finally {
    boot.dispose();
  }
});
