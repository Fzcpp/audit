import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { createDocumentSync } from '../../src/air-web-boot/doc-sync.mjs';
import { buildAssemblyHtml } from '../../src/air-web-boot/resources.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { compileCssTextsToRules } from '../../src/air-assembly/css-text.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  DISPLAY,
  STYLE_U32,
  readStyleF32,
  readStyleU32,
} from '../../src/air-contracts/style-contract.mjs';
import {
  createFakeEnv,
  createMockGL2,
  readFontShaperWasm,
  buildTestTtf,
  createRecordingEvaluator,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const VP = Object.freeze({ width: 800, height: 600 });
const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 255];
const BLUE = [0, 0, 255, 255];

function rgba255(record) {
  return [
    readStyleF32(record, STYLE_U32.COLOR_R),
    readStyleF32(record, STYLE_U32.COLOR_G),
    readStyleF32(record, STYLE_U32.COLOR_B),
    readStyleF32(record, STYLE_U32.COLOR_A),
  ].map((v) => Math.round(v * 255));
}

async function createRealBoot(css, bodyHtml, options = {}) {
  const html = `<html><head><style>${css}</style></head><body>${bodyHtml}</body></html>`;
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  const bootOptions = {
    html,
    mode: 'dom-ui',
    evaluator: createRecordingEvaluator().evaluate,
    ...(options.font ? { fontBytes: buildTestTtf(), fontFamily: 'TestSans' } : {}),
    ...(options.bootOptions || {}),
  };
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    viewport: VP,
    options: bootOptions,
  });
  await boot.init();
  return { boot, envBundle };
}

function liveColor(boot, liveNode) {
  const asmNode = boot.documentSync.resolveAssemblyNode(liveNode);
  assert.ok(asmNode, 'live node must be paired with an assembly node');
  const record = boot.runtimeHandle.styleResolver.resolveNode(asmNode, { viewport: VP });
  assert.ok(record, 'assembly node must resolve a StyleRecord');
  return rgba255(record);
}

function layoutBoxOf(boot, liveNode) {
  const asmNode = boot.documentSync.resolveAssemblyNode(liveNode);
  return boot.runtimeHandle.runtime.getLayoutBox(asmNode);
}

function textRunsOf(boot) {
  return (boot.runtimeHandle.diagnostics().renderedRuns || [])
    .filter((run) => run && run.kind === 'text')
    .map((run) => run.text);
}

function bootDrain(doc) {
  if (typeof doc.flushDirtyBatch === 'function') doc.flushDirtyBatch({ notify: false });
}

function createDirectSync(css, bodyHtml) {
  const live = buildDocumentFromHtml(`<html><head><style>${css}</style></head><body>${bodyHtml}</body></html>`);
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

test('M942 doc-sync: toggling active class on child and parent updates computed color via StyleResolver on next sync', async () => {
  const css = [
    '.child { color: #ff0000; width: 100px; height: 20px; }',
    '.child.active { color: #00ff00; }',
    '.parent.active .child { color: #0000ff; }',
  ].join('\n');
  const { boot } = await createRealBoot(css, '<div id="p" class="parent"><div id="c" class="child">item</div></div>');
  try {
    assert.equal(boot.render(16).rendered, true);
    const p = boot.doc.getElementById('p');
    const c = boot.doc.getElementById('c');

    assert.deepEqual(liveColor(boot, c), RED, 'initial stylesheet color');

    c.classList.toggle('active');
    const second = boot.render(32);
    assert.equal(second.rendered, true);
    assert.deepEqual(liveColor(boot, c), GREEN, 'child.active rule applies after classList.toggle(active)');
    assert.equal(liveColor(boot, c) && boot.documentSync.resolveAssemblyNode(c).className, 'child active');

    c.classList.remove('active');
    assert.equal(boot.render(48).rendered, true);
    assert.deepEqual(liveColor(boot, c), RED, 'removing child active restores base color');

    p.classList.add('active');
    assert.equal(boot.render(64).rendered, true);
    assert.deepEqual(liveColor(boot, c), BLUE, '.parent.active .child descendant selector matches after parent class change');

    p.classList.remove('active');
    assert.equal(boot.render(80).rendered, true);
    assert.deepEqual(liveColor(boot, c), RED, 'descendant selector unmatches after parent class removal');
  } finally {
    boot.dispose();
  }
});

test('M942 doc-sync: style.display none -> flex -> none updates layout box presence and visibility', async () => {
  const css = '#box { display: none; width: 140px; height: 35px; background: #00ff00; } #box.shown { display: flex; }';
  const { boot } = await createRealBoot(css, '<div id="box"><span id="inner">in</span></div>');
  try {
    assert.equal(boot.render(16).rendered, true);
    const box = boot.doc.getElementById('box');
    const boxDisplay = () => readStyleU32(boot.runtimeHandle.styleResolver.resolveNode(boot.documentSync.resolveAssemblyNode(box), { viewport: VP }), STYLE_U32.DISPLAY);
    assert.equal(layoutBoxOf(boot, box), null, 'display:none produces no layout box initially');
    assert.equal(box.clientWidth, 0);
    assert.equal(boxDisplay(), DISPLAY.NONE);

    box.style.display = 'flex';
    assert.equal(boot.render(32).rendered, true);
    const flexBox = layoutBoxOf(boot, box);
    assert.ok(flexBox, 'layout box exists after style.display=flex');
    assert.equal(Math.round(flexBox.w), 140);
    assert.equal(Math.round(flexBox.h), 35);
    assert.equal(box.clientWidth, 140);
    assert.equal(box.clientHeight, 35);
    assert.equal(boxDisplay(), DISPLAY.FLEX);

    box.style.removeProperty('display');
    assert.equal(boot.render(48).rendered, true);
    assert.equal(layoutBoxOf(boot, box), null, 'removeProperty(display) restores stylesheet display:none');
    assert.equal(boxDisplay(), DISPLAY.NONE);

    box.style.setProperty('display', 'flex');
    assert.equal(boot.render(64).rendered, true);
    assert.ok(layoutBoxOf(boot, box), 'style.setProperty(display, flex) shows the box');
    assert.ok(layoutBoxOf(boot, boot.doc.getElementById('inner')), 'child inside display:flex container gets a box');

    box.style.display = 'none';
    assert.equal(boot.render(80).rendered, true);
    assert.equal(layoutBoxOf(boot, box), null, 'layout box removed again on display:none');
    assert.equal(layoutBoxOf(boot, boot.doc.getElementById('inner')), null, 'child boxes hidden with display:none subtree');
  } finally {
    boot.dispose();
  }
});

test('M942 doc-sync: textContent, text node data and nodeValue updates change rendered text and glyph count', async () => {
  const css = 'body { margin: 0; } #t { font-family: TestSans; font-size: 20px; color: #ffffff; }';
  const { boot } = await createRealBoot(css, '<div id="t">abc</div>', { font: true });
  try {
    const r1 = boot.render(16);
    assert.equal(r1.rendered, true);
    assert.equal(boot.runtimeHandle.fontState, 'loaded');
    assert.equal(r1.assembly.drawnGlyphs, 3);
    assert.ok(textRunsOf(boot).includes('abc'));

    const t = boot.doc.getElementById('t');
    t.textContent = 'abcdefghij';
    const r2 = boot.render(32);
    assert.equal(r2.rendered, true);
    assert.equal(r2.assembly.drawnGlyphs, 10, 'textContent change updates shaped glyph count');
    assert.ok(textRunsOf(boot).includes('abcdefghij'));
    assert.ok(!textRunsOf(boot).includes('abc'), 'old text string is not duplicated in render plan');
    assert.equal(boot.documentSync.resolveAssemblyNode(t).childNodes.length, 1, 'no duplicate assembly text nodes after textContent write');

    const textNode = t.firstChild;
    assert.equal(textNode.nodeType, 3);
    textNode.data = 'wxyzq';
    const r3 = boot.render(48);
    assert.equal(r3.assembly.drawnGlyphs, 5, 'text node .data setter updates glyph count');
    assert.ok(textRunsOf(boot).includes('wxyzq'));

    textNode.nodeValue = 'hi';
    const r4 = boot.render(64);
    assert.equal(r4.assembly.drawnGlyphs, 2, 'text node .nodeValue setter updates glyph count');
    assert.ok(textRunsOf(boot).includes('hi'));

    t.textContent = '';
    const r5 = boot.render(80);
    assert.equal(r5.assembly.drawnGlyphs, 0, 'clearing textContent renders zero glyphs');
    assert.equal(boot.documentSync.resolveAssemblyNode(t).childNodes.length, 0);
  } finally {
    boot.dispose();
  }
});

test('M942 doc-sync: data-dir attribute selector and disabled attribute/pseudo-class update on next sync', async () => {
  const css = [
    '.pad { width: 40px; height: 20px; }',
    '[data-dir="left"] { width: 222px; height: 33px; }',
    '[data-dir=left] { color: #00ff00; }',
    '.btn { width: 80px; height: 24px; }',
    '.btn:disabled { width: 177px; background: #ff0000; }',
  ].join('\n');
  const { boot } = await createRealBoot(css, '<div id="pad" class="pad">p</div><button id="btn" class="btn">B</button>');
  try {
    assert.equal(boot.render(16).rendered, true);
    const pad = boot.doc.getElementById('pad');
    const btn = boot.doc.getElementById('btn');
    assert.equal(Math.round(layoutBoxOf(boot, pad).w), 40);

    pad.setAttribute('data-dir', 'left');
    assert.equal(boot.render(32).rendered, true);
    const leftBox = layoutBoxOf(boot, pad);
    assert.equal(Math.round(leftBox.w), 222, '[data-dir="left"] rule applies after setAttribute');
    assert.equal(Math.round(leftBox.h), 33);
    assert.deepEqual(liveColor(boot, pad), GREEN, '[data-dir=left] unquoted selector also matches');

    pad.setAttribute('data-dir', 'right');
    assert.equal(boot.render(48).rendered, true);
    assert.equal(Math.round(layoutBoxOf(boot, pad).w), 40, 'changing attribute value unmatches [data-dir=left]');

    btn.setAttribute('disabled', '');
    assert.equal(boot.render(64).rendered, true);
    assert.equal(Math.round(layoutBoxOf(boot, btn).w), 177, ':disabled matches after setAttribute(disabled)');
    assert.equal(boot.documentSync.resolveAssemblyNode(btn).getAttribute('disabled'), '');

    btn.removeAttribute('disabled');
    assert.equal(boot.render(80).rendered, true);
    assert.equal(Math.round(layoutBoxOf(boot, btn).w), 80, ':disabled unmatches after removeAttribute');

    btn.disabled = true;
    assert.equal(boot.render(96).rendered, true);
    assert.equal(Math.round(layoutBoxOf(boot, btn).w), 177, '.disabled IDL reflection reaches assembly and selector');
  } finally {
    boot.dispose();
  }
});

test('M942 doc-sync: appendChild/removeChild/replaceChildren/reorder update child count with no stale assembly nodes', async () => {
  const css = '.row { height: 12px; }';
  const { boot } = await createRealBoot(css, '<ul id="list"><li id="a" class="row">A</li><li id="b" class="row">B</li></ul><div id="other"></div>');
  try {
    assert.equal(boot.render(16).rendered, true);
    const list = boot.doc.getElementById('list');
    const other = boot.doc.getElementById('other');
    const a = boot.doc.getElementById('a');
    const b = boot.doc.getElementById('b');
    const asmList = () => boot.documentSync.resolveAssemblyNode(list);

    assert.equal(asmList().childNodes.length, 2);

    const c = boot.doc.createElement('li');
    c.id = 'c';
    c.className = 'row';
    c.textContent = 'C';
    list.appendChild(c);
    assert.equal(boot.render(32).rendered, true);
    assert.equal(asmList().childNodes.length, 3, 'appendChild increases assembly child count');
    assert.equal(asmList().childNodes[2].textContent, 'C');
    assert.ok(textRunsOf(boot).includes('C'));

    list.removeChild(a);
    assert.equal(boot.render(48).rendered, true);
    assert.equal(asmList().childNodes.length, 2, 'removeChild decreases assembly child count');
    assert.ok(!asmList().contains(boot.documentSync.resolveAssemblyNode(a)) || boot.documentSync.resolveAssemblyNode(a) === undefined);
    assert.equal(boot.runtimeHandle.doc.getElementById('a'), null, 'removed element is not found by id in assembly document');
    assert.equal(layoutBoxOf(boot, a), null, 'removed node no longer receives layout boxes');
    assert.ok(!textRunsOf(boot).includes('A'), 'removed text is not rendered');

    list.replaceChildren(b, c);
    assert.equal(boot.render(64).rendered, true);
    assert.equal(asmList().childNodes.length, 2);
    assert.equal(boot.documentSync.resolveAssemblyNode(b).parentNode, asmList());

    list.insertBefore(c, b);
    assert.equal(boot.render(80).rendered, true);
    const asmB = boot.documentSync.resolveAssemblyNode(b);
    const asmC = boot.documentSync.resolveAssemblyNode(c);
    assert.deepEqual(asmList().childNodes, [asmC, asmB], 'assembly child order matches reordered live DOM');
    assert.equal(boot.documentSync.resolveAssemblyNode(c), asmC, 'node identity preserved across reorder');

    other.appendChild(c);
    assert.equal(boot.render(96).rendered, true);
    assert.equal(asmList().childNodes.length, 1, 'moving child to another parent removes it from old assembly parent');
    assert.equal(boot.documentSync.resolveAssemblyNode(other).childNodes.length, 1);
    assert.equal(boot.documentSync.resolveAssemblyNode(c).parentNode, boot.documentSync.resolveAssemblyNode(other));

    list.replaceChildren();
    assert.equal(boot.render(112).rendered, true);
    assert.equal(asmList().childNodes.length, 0, 'empty replaceChildren clears all mirrored children');
  } finally {
    boot.dispose();
  }
});

test('M942 doc-sync: DocumentFragment insertion and syncWholeTree after reorder keep identity and flatten fragments', () => {
  const live = buildDocumentFromHtml('<html><body><div id="host"><span id="a">A</span><span id="b">B</span></div></body></html>');
  const info = buildAssemblyHtml(live, '');
  const asm = buildDocumentFromHtml(info.html);
  const sync = createDocumentSync({ liveDoc: live, assemblyDoc: asm });
  sync.pairAll();
  sync.syncWholeTree();

  const host = live.getElementById('host');
  const a = live.getElementById('a');
  const b = live.getElementById('b');
  const asmA0 = sync.resolveAssemblyNode(a);
  const asmB0 = sync.resolveAssemblyNode(b);

  const frag = live.createDocumentFragment();
  const f1 = live.createElement('em');
  f1.id = 'f1';
  f1.textContent = 'frag-one';
  const f2 = live.createElement('em');
  f2.id = 'f2';
  f2.textContent = 'frag-two';
  frag.appendChild(f1);
  frag.appendChild(f2);
  host.appendChild(frag);
  assert.equal(frag.childNodes.length, 0, 'standard appendChild(fragment) drains fragment children into host');
  const res = sync.flushLiveDirty();
  assert.ok(res.records.length >= 1);
  const asmHost = sync.resolveAssemblyNode(host);
  assert.equal(asmHost.childNodes.length, 4, 'fragment children mirrored individually without fragment wrapper');
  assert.equal(asm.querySelectorAll('em').length, 2);

  // Reorder same-tag siblings and run syncWholeTree directly (before dirty flush).
  host.insertBefore(b, a);
  const asmB_before = sync.resolveAssemblyNode(b);
  const asmA_before = sync.resolveAssemblyNode(a);
  sync.syncWholeTree();
  assert.equal(sync.resolveAssemblyNode(b), asmB_before, 'pairAll never re-pairs already-paired nodes to different assembly nodes');
  assert.equal(sync.resolveAssemblyNode(a), asmA_before);
  assert.deepEqual(
    sync.resolveAssemblyNode(host).childNodes.map((n) => n.getAttribute('id')),
    ['b', 'a', 'f1', 'f2'],
  );
  assert.ok(sync.resolveLiveNode(asmB0) === b && sync.resolveLiveNode(asmA0) === a);
});

test('M942 doc-sync: refreshLiveStyle reflects between-frame self, descendant, attribute, disabled, and sibling changes and preserves runtime dirty forwarding', async () => {
  const css = [
    '.child { color: #ff0000; width: 100px; height: 20px; }',
    '.child.active { background-color: #00ff00; }',
    '.parent.active .child { color: #0000ff; }',
    '.sib.active ~ .child { text-decoration: underline; }',
    '.child[data-dir="left"] { width: 260px; }',
    'button:disabled { width: 190px; height: 22px; }',
  ].join('\n');
  const body = '<div id="p" class="parent"><i id="s" class="sib"></i><div id="c" class="child">x</div></div><button id="b">b</button>';
  const { boot } = await createRealBoot(css, body);
  try {
    assert.equal(boot.render(16).rendered, true);
    boot.documentSync.markStylesResolved();
    const resolver = boot.runtimeHandle.styleResolver;
    const p = boot.doc.getElementById('p');
    const c = boot.doc.getElementById('c');
    const b = boot.doc.getElementById('b');

    c.classList.toggle('active');
    const rSelf = boot.documentSync.refreshLiveStyle(c, resolver, { viewport: VP });
    assert.ok(rSelf && rSelf.u32, 'self class refresh returns a StyleRecord');
    assert.deepEqual(rgba255(rSelf), RED, 'self .active class with background-color does not change text color');

    c.classList.remove('active');
    assert.equal(boot.render(32).rendered, true);
    boot.documentSync.markStylesResolved();

    p.classList.add('active');
    assert.deepEqual(
      rgba255(boot.documentSync.refreshLiveStyle(c, resolver, { viewport: VP })),
      BLUE,
      'refreshLiveStyle on child reflects unflushed ancestor class change',
    );
    assert.equal(boot.doc.hasPendingDirty(), false, 'refreshLiveStyle drained live dirty queue internally');
    assert.equal(boot.render(48).rendered, true, 'internally drained records are re-buffered so boot render is not skipped as clean');
    assert.deepEqual(liveColor(boot, c), BLUE, 'rendered frame after refreshLiveStyle still resolves descendant color');
    assert.equal(c.clientWidth, 100);

    p.classList.remove('active');
    c.classList.add('active');
    c.setAttribute('data-dir', 'left');
    const rAttr = boot.documentSync.refreshLiveStyle(c, resolver, { viewport: VP });
    assert.ok(rAttr, 'attribute + class refresh returns a StyleRecord');

    b.disabled = true;
    const rBtn = boot.documentSync.refreshLiveStyle(b, resolver, { viewport: VP });
    assert.ok(rBtn);
    assert.equal(boot.render(64).rendered, true);
    assert.equal(Math.round(layoutBoxOf(boot, b).w), 190, 'layout width reflects disabled style after refreshLiveStyle ran first');
    assert.equal(Math.round(layoutBoxOf(boot, c).w), 260, 'layout width reflects [data-dir=left] after refreshLiveStyle ran first');
  } finally {
    boot.dispose();
  }
});

test('M942 doc-sync: refreshLiveStyle updates self inline style, class, attribute, and sibling-combinator selectors with real StyleResolver', () => {
  const css = [
    '.child { color: #ff0000; }',
    '.child.active { color: #00ff00; }',
    '.parent.active .child { color: #0000ff; }',
    '.sib.active + .child { color: #ffff00; }',
  ].join('\n');
  const { live, resolver, sync } = createDirectSync(css, '<div id="p" class="parent"><span id="s" class="sib"></span><span id="c" class="child">t</span></div>');
  const c = live.getElementById('c');
  const s = live.getElementById('s');

  assert.deepEqual(rgba255(sync.refreshLiveStyle(c, resolver, { viewport: VP })), RED);
  c.classList.add('active');
  assert.deepEqual(rgba255(sync.refreshLiveStyle(c, resolver, { viewport: VP })), GREEN, 'self class change reflected without flush');

  c.classList.remove('active');
  sync.flushLiveDirty();
  const f1 = sync.flushLiveDirty();
  assert.ok(Array.isArray(f1.records));

  live.getElementById('p').classList.add('active');
  assert.deepEqual(rgba255(sync.refreshLiveStyle(c, resolver, { viewport: VP })), BLUE, 'descendant selector via refreshLiveStyle');

  live.getElementById('p').classList.remove('active');
  s.classList.add('active');
  assert.deepEqual(rgba255(sync.refreshLiveStyle(c, resolver, { viewport: VP })), [255, 255, 0, 255], 'sibling selector via refreshLiveStyle');

  // Flushed sibling dirty records must still be delivered by flushLiveDirty for the runtime frame.
  const f2 = sync.flushLiveDirty();
  assert.ok(f2.records.length > 0, 'internally flushed dirty records are not lost for next frame');
  resolver.resolveDirty(f2.records, { viewport: VP });
  sync.markStylesResolved();
  const asmC = sync.resolveAssemblyNode(c);
  assert.deepEqual(rgba255(resolver.resolveNode(asmC, { viewport: VP })), [255, 255, 0, 255]);
});

test('M942 doc-sync: SUBTREE batch records, style.setProperty vs cssText, and replaceChildren propagate to assembly styles and layout', async () => {
  const css = '.sub { color: #ff0000; } .sub.on { color: #00ff00; } .blk { display: block; width: 60px; height: 20px; }';
  const { boot } = await createRealBoot(css, '<div id="root"><div id="wrap"><span id="target" class="sub blk">hello</span></div></div>');
  try {
    assert.equal(boot.render(16).rendered, true);
    const wrap = boot.doc.getElementById('wrap');
    const target = boot.doc.getElementById('target');

    // Multiple descendant mutations coalesced under a manual SUBTREE record:
    target.classList.add('on');
    target.style.setProperty('width', '185px', 'important');
    boot.doc.flushDirtyBatch({ notify: false });
    boot.documentSync.syncBatch([{ node: wrap, mask: 64 }]); // DIRTY.SUBTREE
    boot.runtimeHandle.runtime.handleDirty([{ node: boot.documentSync.resolveAssemblyNode(wrap), mask: 64 }]);
    assert.equal(boot.render(32).rendered, true);
    assert.deepEqual(liveColor(boot, target), GREEN, 'SUBTREE sync mirrors descendant class change');
    assert.equal(Math.round(layoutBoxOf(boot, target).w), 185, 'SUBTREE sync mirrors setProperty width');

    target.style.cssText = 'height: 45px';
    assert.equal(boot.render(48).rendered, true);
    assert.equal(Math.round(layoutBoxOf(boot, target).h), 45, 'cssText update applies height');
    assert.equal(target.style.width, '', 'cssText replacement drops previous inline width');

    wrap.replaceChildren(target, boot.doc.createTextNode('tail'));
    assert.equal(boot.render(64).rendered, true);
    const asmWrap = boot.documentSync.resolveAssemblyNode(wrap);
    assert.equal(asmWrap.childNodes.length, 2, 'replaceChildren mirrors element + text node children');
    assert.equal(asmWrap.childNodes[1].nodeType, 3);
    assert.equal(asmWrap.childNodes[1].data, 'tail');
  } finally {
    boot.dispose();
  }
});

test('M942 doc-sync: never throws on cyclic, hostile-proxy, or clone-less custom-element-like duck nodes and keeps text data fallback', () => {
  const { live, sync } = createDirectSync('', '<div id="mount"></div>');
  const mount = live.getElementById('mount');
  const asmMount = sync.resolveAssemblyNode(mount);

  const dataOnlyText = { nodeType: 3, nodeName: '#text', data: 'first', parentNode: null };
  const nodeValueOnlyText = { nodeType: 3, nodeName: '#text', nodeValue: 'second', parentNode: null };
  const fragDuck = {
    nodeType: 11,
    nodeName: '#document-fragment',
    childNodes: [dataOnlyText, nodeValueOnlyText],
    parentNode: null,
  };
  const widgetDuck = {
    nodeType: 1,
    tagName: 'X-PANEL',
    nodeName: 'X-PANEL',
    _tagLower: 'x-panel',
    childNodes: [fragDuck],
    parentNode: mount,
    _attrs: new Map([['id', 'panel1'], ['data-role', 'card']]),
    _cls: ['panel'],
    style: { display: 'flex', width: '120px' },
  };
  dataOnlyText.parentNode = fragDuck;
  nodeValueOnlyText.parentNode = fragDuck;
  fragDuck.parentNode = widgetDuck;
  // Self-cycle in childNodes must not recurse forever or throw.
  fragDuck.childNodes.push(widgetDuck);

  const hostileProxy = new Proxy({}, {
    get() { throw new Error('hostile getter'); },
    set() { throw new Error('hostile setter'); },
  });

  const origKids = mount.childNodes;
  try {
    mount.childNodes = [widgetDuck];
    assert.doesNotThrow(() => {
      sync.syncBatch([
        { node: mount, mask: 16 },
        { node: widgetDuck, mask: 64 },
        hostileProxy,
        null,
        42,
        'not-a-node',
        { get node() { throw new Error('bad record'); } },
      ]);
      sync.syncWholeTree();
      sync.refreshLiveStyle(widgetDuck, null, { viewport: VP });
    });

    const asmWidget = sync.resolveAssemblyNode(widgetDuck);
    assert.ok(asmWidget, 'clone-less duck element mirrored via createElement fallback');
    assert.equal(asmWidget.tagName, 'X-PANEL');
    assert.equal(asmWidget.getAttribute('id'), 'panel1');
    assert.equal(asmWidget.getAttribute('data-role'), 'card');
    assert.equal(asmWidget.childNodes.length, 2, 'fragment in duck childNodes flattened; cyclic self reference skipped');
    assert.equal(asmWidget.textContent, 'firstsecond', 'data-only and nodeValue-only duck text mirrored (never undefined)');
    assert.equal(asmMount.childNodes.length, 1);

    dataOnlyText.data = 'changed-data';
    assert.doesNotThrow(() => sync.syncBatch([{ node: dataOnlyText, mask: 1 }]));
    const asmText = sync.resolveAssemblyNode(dataOnlyText);
    assert.ok(asmText, 'duck text node paired');
    assert.equal(asmText._data, 'changed-data', 'text node .data update mirrored without clobbering to undefined');

    // Removing the duck widget from live mount must detach its assembly mirror without stale children left under mount.
    mount.childNodes = [];
    assert.doesNotThrow(() => sync.syncBatch([{ node: mount, mask: 48 }]));
    assert.equal(asmMount.childNodes.length, 0, 'removed child leaves no stale assembly nodes');
    assert.equal(asmWidget.parentNode, null, 'detached assembly mirror parentNode cleared');
  } finally {
    mount.childNodes = origKids;
    sync.dispose();
  }
});

test('M942 doc-sync: externally drained live dirty queue followed by syncWholeTree still forwards dirty records incrementally', async () => {
  const css = '.box { color: #ff0000; width: 80px; height: 20px; } .box.active { color: #00ff00; width: 140px; }';
  const { boot } = await createRealBoot(css, '<div class="box" id="c1">one</div><div class="box" id="c2">two</div><div class="box" id="c3">three</div>');
  try {
    assert.equal(boot.render(16).rendered, true);
    const c2 = boot.doc.getElementById('c2');
    const c3 = boot.doc.getElementById('c3');
    const asmC1 = boot.documentSync.resolveAssemblyNode(boot.doc.getElementById('c1'));
    const asmC3 = boot.documentSync.resolveAssemblyNode(c3);

    // Simulate an external consumer draining liveDoc's dirty batch before doc-sync sees it:
    c2.classList.add('active');
    c2.style.width = '175px';
    const stolen = boot.doc.flushDirtyBatch({ notify: false });
    assert.ok(stolen.length > 0 && boot.doc.hasPendingDirty() === false);

    // syncWholeTree must reconcile and buffer dirty records so the next flushLiveDirty forwards them.
    boot.documentSync.syncWholeTree();
    assert.equal(boot.documentSync.resolveAssemblyNode(c2).className, 'box active');
    assert.equal(boot.render(32).rendered, true, 'frame is not skipped as clean after buffered syncWholeTree');
    assert.deepEqual(liveColor(boot, c2), GREEN);
    assert.equal(c2.clientWidth, 175, 'inline style width mirrored and laid out after external dirty drain + syncWholeTree');
    assert.equal(layoutBoxOf(boot, c3).w, 80, 'unmodified sibling width unchanged');
    assert.ok(boot.documentSync.resolveAssemblyNode(c2) !== asmC1 && boot.documentSync.resolveAssemblyNode(c2) !== asmC3);
  } finally {
    boot.dispose();
  }
});

test('M942 doc-sync: incremental syncBatch only recomputes affected subtree with real StyleResolver and detached-only REMOVE detaches stale mirror', () => {
  const css = '.leaf.active { color: #00ff00; } .leaf { color: #ff0000; }';
  const { live, resolver, sync } = createDirectSync(css, '<div id="a"><span id="a1" class="leaf">1</span></div><div id="b"><span id="b1" class="leaf">2</span></div><div id="c"><span id="c1" class="leaf">3</span></div>');
  const a1 = live.getElementById('a1');
  const b1 = live.getElementById('b1');
  const asmB1 = sync.resolveAssemblyNode(b1);

  a1.classList.add('active');
  const f = sync.flushLiveDirty();
  const res = resolver.resolveDirty(f.records, { viewport: VP });
  const recomputed = new Set(res.recomputedNodes);
  assert.ok(!recomputed.has(asmB1), 'unrelated sibling branch is a cache hit, not full-document recomputed');
  assert.deepEqual(rgba255(res.styles.get(sync.resolveAssemblyNode(a1)) || resolver.resolveNode(sync.resolveAssemblyNode(a1), { viewport: VP })), GREEN);
  sync.markStylesResolved();

  // Detach a child in live DOM but only deliver its REMOVE dirty record (parent record already drained externally):
  const b = live.getElementById('b');
  b.removeChild(b1);
  bootDrain(live);
  const asmB = sync.resolveAssemblyNode(b);
  const asmB1Mirror = sync.resolveAssemblyNode(b1);
  const r = sync.syncBatch([{ node: b1, mask: 32 }]); // DIRTY.REMOVE
  resolver.resolveDirty(r.records, { viewport: VP });
  assert.equal(asmB.childNodes.includes(asmB1Mirror), false, 'assembly parent no longer contains removed child');
  assert.equal(asmB1Mirror.parentNode, null, 'removed mirror detached from parentNode');
  assert.equal(b1.parentNode, null);
});

test('M942 doc-sync P1-1: detached subtree mutated across a frame heals text, display and children on reinsert', async () => {
  const css = 'body { margin: 0; } #txt { font-family: TestSans; font-size: 20px; color: #ffffff; }';
  const { boot } = await createRealBoot(css, '<div id="wrap"><div id="panel" style="display:block"><span id="txt">Hello</span></div></div>', { font: true });
  try {
    assert.equal(boot.render(16).rendered, true);
    const wrap = boot.doc.getElementById('wrap');
    const panel = boot.doc.getElementById('panel');
    const txt = boot.doc.getElementById('txt');
    const asmPanel = boot.documentSync.resolveAssemblyNode(panel);
    const asmTxt = boot.documentSync.resolveAssemblyNode(txt);

    wrap.removeChild(panel);
    txt.textContent = 'Score: 10';
    panel.style.display = 'none';
    const extra = boot.doc.createElement('span');
    extra.id = 'extra';
    extra.textContent = 'NEWCHILD';
    panel.appendChild(extra);
    assert.equal(boot.render(32).rendered, true);
    assert.equal(boot.documentSync.resolveAssemblyNode(wrap).childNodes.length, 0, 'detached panel mirror is parked off-tree while detached');

    wrap.appendChild(panel);
    assert.equal(boot.render(48).rendered, true);
    assert.equal(boot.documentSync.resolveAssemblyNode(panel), asmPanel, 'reinsert reuses the retained assembly mirror');
    assert.equal(boot.documentSync.resolveAssemblyNode(txt), asmTxt, 'descendant mirror identity preserved across detach/reinsert');
    assert.equal(asmTxt.textContent, 'Score: 10', 'textContent changed while detached is mirrored on reinsert');
    assert.equal(asmPanel.childNodes.length, 2, 'child appended while detached appears on reinsert; no stale or duplicated children');
    assert.equal(boot.documentSync.resolveAssemblyNode(extra).textContent, 'NEWCHILD');
    assert.equal(asmPanel.getAttribute('style'), 'display: none', 'inline style changed while detached is mirrored on reinsert');
    assert.equal(layoutBoxOf(boot, panel), null, 'display:none set while detached removes the layout box after reinsert');
    assert.ok(!textRunsOf(boot).includes('Hello'), 'stale pre-detach text is not rendered');
    panel.style.display = 'block';
    assert.equal(boot.render(64).rendered, true);
    assert.ok(textRunsOf(boot).includes('Score: 10'), 'detached text edit is rendered once the panel is shown again');
    assert.ok(textRunsOf(boot).includes('NEWCHILD'), 'detached appended child text is rendered once the panel is shown again');
    assert.equal(asmTxt.textContent, 'Score: 10');
    assert.equal(asmPanel.childNodes.length, 2);
  } finally {
    boot.dispose();
  }
});

test('M942 doc-sync P1-1: replaceChildren while detached across a frame clears stale assembly text on reinsert', async () => {
  const { boot } = await createRealBoot('body { margin: 0; }', '<div id="wrap"><div id="b">INITIAL</div></div>');
  try {
    assert.equal(boot.render(16).rendered, true);
    const wrap = boot.doc.getElementById('wrap');
    const b = boot.doc.getElementById('b');
    wrap.removeChild(b);
    b.replaceChildren();
    assert.equal(boot.render(32).rendered, true);
    wrap.appendChild(b);
    assert.equal(boot.render(48).rendered, true);
    assert.equal(b.textContent, '');
    assert.equal(boot.documentSync.resolveAssemblyNode(b).textContent, '', 'empty replaceChildren while detached does not resurrect INITIAL text');
    assert.equal(boot.documentSync.resolveAssemblyNode(b).childNodes.length, 0);
    assert.ok(!textRunsOf(boot).includes('INITIAL'));
  } finally {
    boot.dispose();
  }
});

test('M942 doc-sync P1-1: class and attribute changes while detached update resolved style and layout on reinsert', async () => {
  const css = [
    '.box { color: #ff0000; width: 80px; height: 20px; }',
    '.box.on { color: #00ff00; width: 140px; }',
    '.box.on .inner { color: #0000ff; } .inner { color: #ff0000; }',
    '.pad { width: 40px; height: 20px; }',
    '[data-dir="left"] { width: 222px; height: 33px; }',
  ].join('\n');
  const { boot } = await createRealBoot(css, '<div id="wrap"><div id="b" class="box"><span id="inner" class="inner">x</span></div><div id="pad" class="pad">p</div></div>');
  try {
    assert.equal(boot.render(16).rendered, true);
    const wrap = boot.doc.getElementById('wrap');
    const b = boot.doc.getElementById('b');
    const inner = boot.doc.getElementById('inner');
    const pad = boot.doc.getElementById('pad');
    assert.deepEqual(liveColor(boot, inner), RED);

    wrap.removeChild(b);
    wrap.removeChild(pad);
    b.classList.add('on');
    pad.setAttribute('data-dir', 'left');
    assert.equal(boot.render(32).rendered, true);

    wrap.appendChild(b);
    wrap.appendChild(pad);
    assert.equal(boot.render(48).rendered, true);
    assert.equal(boot.documentSync.resolveAssemblyNode(b).className, 'box on', 'class added while detached is mirrored');
    assert.deepEqual(liveColor(boot, inner), BLUE, 'descendant selector reflects class added while detached');
    assert.equal(Math.round(layoutBoxOf(boot, b).w), 140, 'layout width reflects .on rule after reinsert');
    assert.equal(boot.documentSync.resolveAssemblyNode(pad).getAttribute('data-dir'), 'left', 'attribute set while detached is mirrored');
    assert.equal(Math.round(layoutBoxOf(boot, pad).w), 222, 'layout width reflects [data-dir=left] after reinsert');
    assert.equal(Math.round(layoutBoxOf(boot, pad).h), 33);
    assert.equal(Math.round(pad.clientWidth), 222);
  } finally {
    boot.dispose();
  }
});

test('M942 doc-sync P1-1: cross-parent move with detached text edit and glyph update renders in the new parent', async () => {
  const css = 'body { margin: 0; } #b { font-family: TestSans; font-size: 20px; }';
  const { boot } = await createRealBoot(css, '<div id="a"><div id="b">abc</div></div><div id="c"></div>', { font: true });
  try {
    const r1 = boot.render(16);
    assert.equal(r1.assembly.drawnGlyphs, 3);
    const a = boot.doc.getElementById('a');
    const c = boot.doc.getElementById('c');
    const b = boot.doc.getElementById('b');
    a.removeChild(b);
    b.textContent = 'abcdefghij';
    assert.equal(boot.render(32).rendered, true);
    c.appendChild(b);
    const r3 = boot.render(48);
    assert.equal(r3.rendered, true);
    assert.equal(boot.documentSync.resolveAssemblyNode(a).childNodes.length, 0, 'old assembly parent releases the moved subtree');
    assert.equal(boot.documentSync.resolveAssemblyNode(c).childNodes.length, 1, 'new assembly parent contains the moved subtree once');
    assert.equal(boot.documentSync.resolveAssemblyNode(b).textContent, 'abcdefghij', 'detached text edit follows the node to its new parent');
    assert.equal(r3.assembly.drawnGlyphs, 10, 'glyph count reflects detached text edit after cross-parent reinsert');
    assert.ok(textRunsOf(boot).includes('abcdefghij'));
    assert.ok(!textRunsOf(boot).includes('abc'));
  } finally {
    boot.dispose();
  }
});

test('M942 doc-sync P1-1: text node data changed while detached heals on reinsert and permanent removal never resurrects', async () => {
  const { boot } = await createRealBoot('body { margin: 0; }', '<div id="wrap"><div id="panel"><span id="txt">Hello</span></div><div id="gone">GONE</div></div>');
  try {
    assert.equal(boot.render(16).rendered, true);
    const wrap = boot.doc.getElementById('wrap');
    const panel = boot.doc.getElementById('panel');
    const txt = boot.doc.getElementById('txt');
    const gone = boot.doc.getElementById('gone');
    const textNode = txt.firstChild;

    wrap.removeChild(panel);
    wrap.removeChild(gone);
    textNode.data = 'DataChanged';
    gone.textContent = 'STAYS-GONE';
    assert.equal(boot.render(32).rendered, true);
    assert.equal(boot.documentSync.resolveAssemblyNode(wrap).childNodes.length, 0, 'both detached mirrors are parked');
    assert.equal(boot.runtimeHandle.doc.getElementById('gone'), null, 'permanently removed node is absent from the assembly document');

    wrap.appendChild(panel);
    assert.equal(boot.render(48).rendered, true);
    assert.equal(boot.documentSync.resolveAssemblyNode(txt).textContent, 'DataChanged', 'text node .data changed while detached is mirrored on reinsert');
    assert.equal(boot.documentSync.resolveAssemblyNode(wrap).childNodes.length, 1, 'only the reinserted subtree returns; permanent removal stays removed');
    assert.equal(boot.runtimeHandle.doc.getElementById('gone'), null);
    assert.ok(!textRunsOf(boot).includes('STAYS-GONE'));
  } finally {
    boot.dispose();
  }
});

test('M942 doc-sync P1-1: direct sync heals detached class across flushes and preserves unrelated cache hits', () => {
  const css = '.leaf { color: #ff0000; } .leaf.on { color: #00ff00; }';
  const { live, resolver, sync } = createDirectSync(css, '<div id="wrap"><span id="x" class="leaf">x</span></div><div id="other"><span id="y" class="leaf">y</span></div>');
  const wrap = live.getElementById('wrap');
  const x = live.getElementById('x');
  const asmY = sync.resolveAssemblyNode(live.getElementById('y'));

  wrap.removeChild(x);
  x.classList.add('on');
  const f1 = sync.flushLiveDirty();
  const r1 = resolver.resolveDirty(f1.records, { viewport: VP });
  sync.markStylesResolved();
  assert.equal(sync.resolveAssemblyNode(wrap).childNodes.includes(sync.resolveAssemblyNode(x)), false, 'detached mirror parked after first flush');

  x.style.width = '199px';
  const f2 = sync.flushLiveDirty();
  resolver.resolveDirty(f2.records, { viewport: VP });
  sync.markStylesResolved();

  wrap.appendChild(x);
  const f3 = sync.flushLiveDirty();
  assert.ok(f3.records.length > 0, 'reinsert in a fresh batch forwards dirty records for the healed subtree');
  const r3 = resolver.resolveDirty(f3.records, { viewport: VP });
  sync.markStylesResolved();
  const asmX = sync.resolveAssemblyNode(x);
  assert.equal(asmX.className, 'leaf on', 'class from the first detached frame is not lost by the second');
  assert.deepEqual(rgba255(resolver.resolveNode(asmX, { viewport: VP })), GREEN, 'resolved color reflects detached class edit');
  assert.ok(!new Set(r3.recomputedNodes).has(asmY), 'unrelated sibling branch stays a cache hit during healed reinsert');
  assert.ok(r1.recomputedNodes.length >= 0);
  sync.dispose();
});
