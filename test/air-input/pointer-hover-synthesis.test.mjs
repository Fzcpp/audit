/**
 * M1486 (inputhoverfix): hover / mouseenter synthesis in the AIR input bridge.
 *
 * M1457 dual-arm gameplay gate found clash-royale deck screen showing the default
 * detail card ("骑士") in AIR while original Chrome shows the collection card under
 * the stationary pointer ("哥布林", 14.95% panel pixel diff): clicking
 * `#main-menu .deck-preview` at (280,717) leaves the real pointer there; the deck
 * screen then renders cards under the same stationary pointer and Chrome fires
 * mouseenter/mouseover on the new card (updating the detail panel), whereas the
 * bridge only updated hover on input events and stayed on the old button.
 *
 * This file pins:
 *  - direct pointerdown+pointerup click (no prior pointermove) synthesizes the
 *    full pointer/mouse enter/over chain on the deepest hit node and ancestors
 *    (non-bubbling enter reaches only its own node; delegated mouseover bubbles
 *    to the collection container with target=deepest label);
 *  - event fields on hover boundary events (relatedTarget, bubbles, cancelable,
 *    clientX/clientY/pageX/pageY, pointerId/pointerType on pointer only);
 *  - sibling moves fire out/leave/enter/over with shared ancestors excluded from
 *    leave/enter (no duplicate leave/enter on the common container);
 *  - delegated container mouseover + card-level mouseenter update detail state on a
 *    direct click, exactly like clash-royale's collection card;
 *  - moving to an empty region clears hover once and re-entry fires enter again;
 *  - repeated same-target pointermoves never re-fire enter/over;
 *  - post-click stationary-pointer reconciliation: clicking a menu button whose
 *    handler swaps the screen/layout under the pointer synthesizes out/leave on the
 *    old chain and enter/over on the newly laid-out card (mouse + pointer channels);
 *  - click-handler node replacement (innerHTML reset) re-enters the replacement
 *    card under the stationary pointer;
 *  - explicit bridge.reconcileHover() for asynchronous layout changes and its
 *    idempotence;
 *  - options.synthesizeHover === false opts out of boundary synthesis while the
 *    click and :hover pseudo tracking still work.
 *
 * Pure Node: real VirtualDocument + Map layout provider, no browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/bridge.mjs';
import { getHitCore } from './helpers.mjs';
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

const BOUNDARY = [
  'pointerout', 'mouseout', 'pointerleave', 'mouseleave',
  'pointerenter', 'mouseenter', 'pointerover', 'mouseover',
];

function rect(x, y, width, height) {
  return { x, y, width, height };
}

function idOf(node) {
  if (!node) return null;
  return node.id || node.tagName || 'doc';
}

function recordBoundary(nodes, log) {
  for (const node of nodes) {
    for (const type of BOUNDARY) {
      node.addEventListener(type, (e) => {
        log.push({
          type,
          listener: idOf(node),
          target: idOf(e.target),
          currentTarget: idOf(e.currentTarget),
          targetIsSelf: e.target === node,
          related: e.relatedTarget ? idOf(e.relatedTarget) : null,
          bubbles: e.bubbles,
          cancelable: e.cancelable,
          x: e.clientX,
          y: e.clientY,
          pageX: e.pageX,
          pageY: e.pageY,
          pointerId: e.pointerId,
          pointerType: e.pointerType,
        });
      });
    }
  }
}

function cardScene(bridgeOptions = {}) {
  const d = createVirtualDocument(null);
  d.body.innerHTML = '<div id="collection">'
    + '<button id="card1" data-card="card1"><span id="label1">Card 1</span></button>'
    + '<button id="card2" data-card="card2"><span id="label2">Card 2</span></button>'
    + '</div>'
    + '<div id="detail">knight</div>';
  const el = (id) => d.getElementById(id);
  const collection = el('collection');
  const card1 = el('card1');
  const label1 = el('label1');
  const card2 = el('card2');
  const label2 = el('label2');
  const detail = el('detail');
  const rects = new Map([
    [collection, rect(0, 0, 400, 200)],
    [card1, rect(0, 0, 120, 160)],
    [label1, rect(10, 10, 80, 20)],
    [card2, rect(200, 0, 120, 160)],
    [label2, rect(210, 10, 80, 20)],
    [detail, rect(500, 300, 200, 300)],
  ]);
  const bridge = createAirInputBridge({
    doc: d,
    getLayoutOf: (node) => rects.get(node) || null,
    ...bridgeOptions,
  });
  // clash-royale style delegated container mouseover updates the detail text.
  collection.addEventListener('mouseover', (e) => {
    let cur = e.target;
    while (cur && cur !== collection && cur.nodeType === 1) {
      const card = cur.dataset && cur.dataset.card;
      if (card) {
        detail.textContent = `delegated:${card}`;
        break;
      }
      cur = cur.parentNode;
    }
  });
  const parts = {
    d,
    collection,
    card1,
    label1,
    card2,
    label2,
    detail,
    rects,
    bridge,
    delegatedDetail: () => detail.textContent,
    node: (id) => el(id),
    pointerDown: (x, y, extra = {}) => bridge.handleInput({
      type: 'pointerdown', x, y, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 1000, ...extra,
    }),
    pointerUp: (x, y, extra = {}) => bridge.handleInput({
      type: 'pointerup', x, y, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 1010, ...extra,
    }),
    pointerMove: (x, y, extra = {}) => bridge.handleInput({
      type: 'pointermove', x, y, pointerId: 1, pointerType: 'mouse', timeStamp: 1020, ...extra,
    }),
  };
  return parts;
}

test('M1486 H1: direct pointerdown+pointerup click with no prior move enters the deepest label and its ancestors (non-bubbling enter, bubbling delegated over)', () => {
  const s = cardScene();
  const { d, bridge, label1, card1, collection } = s;
  const log = [];
  recordBoundary([label1, card1, collection, d.body, d.documentElement], log);
  const order = [];
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    label1.addEventListener(type, (e) => order.push(`${type}:${idOf(e.target)}:${e.bubbles}:${e.cancelable}`));
  }
  assert.equal(s.pointerDown(15, 15), true);
  assert.equal(s.pointerUp(15, 15), true);

  // Enter runs top-down (outer ancestor first) and each node gets pointerenter then mouseenter.
  const enterOrder = log
    .filter((r) => (r.type === 'pointerenter' || r.type === 'mouseenter') && r.targetIsSelf)
    .map((r) => `${r.type}:${r.target}`);
  assert.deepEqual(enterOrder, [
    'pointerenter:HTML', 'mouseenter:HTML',
    'pointerenter:BODY', 'mouseenter:BODY',
    'pointerenter:collection', 'mouseenter:collection',
    'pointerenter:card1', 'mouseenter:card1',
    'pointerenter:label1', 'mouseenter:label1',
  ]);

  // Non-bubbling enter: each listener only observes its own node's enter, never a descendant's.
  for (const [nodeId, node] of [['label1', label1], ['card1', card1], ['collection', collection]]) {
    const enters = log.filter((r) => (r.type === 'pointerenter' || r.type === 'mouseenter') && r.listener === nodeId);
    assert.equal(enters.length, 2, `${nodeId} sees exactly its own pointerenter+mouseenter`);
    for (const rec of enters) {
      assert.equal(rec.target, nodeId, `${nodeId} enter target is itself (no bubble from children)`);
      assert.equal(rec.bubbles, false, `${nodeId} enter must not bubble`);
      assert.equal(rec.cancelable, false, `${nodeId} enter is not cancelable`);
      assert.equal(rec.related, null, `${nodeId} enter from outside has relatedTarget null`);
      assert.equal(rec.x, 15);
      assert.equal(rec.y, 15);
      assert.equal(rec.pageX, 15);
      assert.equal(rec.pageY, 15);
    }
  }
  // Label mouseenter carries the deepest hit target, pointer family carries pointerId/pointerType.
  const labelMouseEnter = log.find((r) => r.type === 'mouseenter' && r.listener === 'label1');
  assert.equal(labelMouseEnter.target, 'label1');
  assert.equal(labelMouseEnter.pointerId, undefined, 'mouseenter has no pointerId');
  assert.equal(labelMouseEnter.pointerType, undefined, 'mouseenter has no pointerType');
  const labelPointerEnter = log.find((r) => r.type === 'pointerenter' && r.listener === 'label1');
  assert.equal(labelPointerEnter.pointerId, 1);
  assert.equal(labelPointerEnter.pointerType, 'mouse');

  // Delegated container mouseover bubbles from the deepest label with target=label.
  const delegatedOvers = log.filter((r) => r.type === 'mouseover' && r.listener === 'collection');
  assert.equal(delegatedOvers.length, 1);
  assert.equal(delegatedOvers[0].target, 'label1');
  assert.equal(delegatedOvers[0].targetIsSelf, false);
  assert.equal(delegatedOvers[0].bubbles, true);
  assert.equal(delegatedOvers[0].cancelable, true);
  assert.equal(delegatedOvers[0].related, null);
  assert.equal(delegatedOvers[0].x, 15);
  assert.equal(delegatedOvers[0].pageY, 15);
  const delegatedPointerOvers = log.filter((r) => r.type === 'pointerover' && r.listener === 'collection');
  assert.equal(delegatedPointerOvers.length, 1);
  assert.equal(delegatedPointerOvers[0].target, 'label1');
  assert.equal(delegatedPointerOvers[0].pointerId, 1);
  assert.equal(delegatedPointerOvers[0].pointerType, 'mouse');

  // Pointer family over precedes mouse family over; all boundary events precede the main pointer events.
  const overTypesForCollection = log.filter((r) => r.listener === 'collection' && (r.type === 'mouseover' || r.type === 'pointerover')).map((r) => r.type);
  assert.deepEqual(overTypesForCollection, ['pointerover', 'mouseover']);
  const clickEvents = order.filter((x) => x.startsWith('click:'));
  assert.deepEqual(clickEvents, ['click:label1:true:true']);
  // Ordering: hover boundary precedes pointerdown; pointerdown -> mousedown -> pointerup -> mouseup -> click.
  const boundaryBeforeMain = log.length; // boundary log recorded separately from `order`
  assert.ok(boundaryBeforeMain >= 20);
  assert.deepEqual(order.map((x) => x.split(':')[0]), ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
  // Hover pseudo lands with the enter chain.
  assert.equal(label1._hasPseudo('hover'), true);
  assert.equal(card1._hasPseudo('hover'), true);
  assert.equal(collection._hasPseudo('hover'), true);
  assert.equal(bridge.getState().hovered, label1);
  // Detail state updated by delegated mouseover via the direct click with no prior move.
  assert.equal(s.detail.textContent, 'delegated:card1');
});

test('M1486 H2: sibling move fires out/leave on old card, enter/over on new card, and never leaves/enters the shared container', () => {
  const s = cardScene();
  const { d, collection, card1, label1, card2, label2 } = s;
  const log = [];
  recordBoundary([label1, card1, card2, label2, collection, d.body, d.documentElement], log);
  assert.equal(s.pointerMove(15, 15), true); // enter card1/label1
  log.length = 0;
  assert.equal(s.pointerMove(215, 15), true); // move to card2/label2
  const text = (r) => `${r.type}:${r.listener}:${r.target}:${r.related}`;
  // Shared ancestors (collection/body/html) receive bubbling out and over only.
  const collectionEvents = log.filter((r) => r.listener === 'collection').map((r) => `${r.type}:${r.target}:${r.related}`);
  assert.deepEqual(collectionEvents, [
    'pointerout:label1:label2',
    'mouseout:label1:label2',
    'pointerover:label2:label1',
    'mouseover:label2:label1',
  ]);
  // Container never gets leave/enter while moving between its own children.
  assert.equal(log.filter((r) => r.listener === 'collection' && (r.type === 'mouseleave' || r.type === 'mouseenter')).length, 0);
  assert.equal(log.filter((r) => r.listener === 'BODY' && (r.type === 'mouseleave' || r.type === 'mouseenter')).length, 0);
  assert.equal(log.filter((r) => r.listener === 'HTML' && (r.type === 'mouseleave' || r.type === 'mouseenter')).length, 0);
  // Old card gets mouseout (bubbles) and mouseleave (non-bubbling) with relatedTarget = new deepest target.
  const card1MouseLeave = log.filter((r) => r.listener === 'card1' && r.type === 'mouseleave');
  assert.equal(card1MouseLeave.length, 1);
  assert.equal(card1MouseLeave[0].target, 'card1');
  assert.equal(card1MouseLeave[0].bubbles, false);
  assert.equal(card1MouseLeave[0].cancelable, false);
  assert.equal(card1MouseLeave[0].related, 'label2');
  const card1MouseOut = log.filter((r) => r.listener === 'card1' && r.type === 'mouseout');
  assert.equal(card1MouseOut.length, 1);
  assert.equal(card1MouseOut[0].target, 'label1');
  assert.equal(card1MouseOut[0].bubbles, true);
  assert.equal(card1MouseOut[0].cancelable, true);
  assert.equal(card1MouseOut[0].related, 'label2');
  // New card gets mouseenter (non-bubbling) before label enter, and bubbling mouseover.
  const card2Enters = log.filter((r) => r.listener === 'card2' && (r.type === 'mouseenter' || r.type === 'pointerenter'));
  assert.deepEqual(card2Enters.map((r) => `${r.type}:${r.target}:${r.related}:${r.bubbles}`), [
    'pointerenter:card2:label1:false',
    'mouseenter:card2:label1:false',
  ]);
  const card2MouseOver = log.filter((r) => r.listener === 'card2' && r.type === 'mouseover');
  assert.equal(card2MouseOver.length, 1);
  assert.equal(card2MouseOver[0].target, 'label2');
  assert.equal(card2MouseOver[0].bubbles, true);
  assert.equal(card2MouseOver[0].related, 'label1');
  // Full expected sequence for the two card subtrees (out -> leave -> enter -> over).
  const core = log.filter((r) => (r.listener === 'label1' || r.listener === 'card1' || r.listener === 'card2' || r.listener === 'label2')
    && BOUNDARY.includes(r.type)).map(text);
  assert.deepEqual(core, [
    'pointerout:label1:label1:label2',
    'pointerout:card1:label1:label2',
    'mouseout:label1:label1:label2',
    'mouseout:card1:label1:label2',
    'pointerleave:label1:label1:label2',
    'mouseleave:label1:label1:label2',
    'pointerleave:card1:card1:label2',
    'mouseleave:card1:card1:label2',
    'pointerenter:card2:card2:label1',
    'mouseenter:card2:card2:label1',
    'pointerenter:label2:label2:label1',
    'mouseenter:label2:label2:label1',
    'pointerover:label2:label2:label1',
    'pointerover:card2:label2:label1',
    'mouseover:label2:label2:label1',
    'mouseover:card2:label2:label1',
  ]);
  // Hover pseudo follows the new chain; delegated container over updated detail text.
  assert.equal(label1._hasPseudo('hover'), false);
  assert.equal(card1._hasPseudo('hover'), false);
  assert.equal(card2._hasPseudo('hover'), true);
  assert.equal(label2._hasPseudo('hover'), true);
  assert.equal(s.bridge.getState().hovered, label2);
  assert.equal(s.detail.textContent, 'delegated:card2');
});

test('M1486 H3: direct click on a card updates detail state via card-level mouseenter and delegated container mouseover before click runs', () => {
  const s = cardScene();
  const seen = { card2Enter: 0, detailAtClick: null };
  s.card2.addEventListener('mouseenter', () => {
    seen.card2Enter += 1;
    s.detail.textContent = 'enter:card2';
  });
  s.card2.addEventListener('click', () => {
    seen.detailAtClick = s.detail.textContent;
  });
  assert.equal(s.pointerDown(215, 15), true);
  assert.equal(s.pointerUp(215, 15), true);
  assert.equal(seen.card2Enter, 1, 'card-level mouseenter fires even though the deepest hit node is the label');
  assert.equal(seen.detailAtClick, 'delegated:card2', 'delegated mouseover ran before the click handler');
  assert.equal(s.delegatedDetail(), 'delegated:card2');
  assert.equal(s.bridge.getState().hovered, s.label2);
});

test('M1486 H4: moving out to an empty region clears hover once with null relatedTarget and re-entry fires enter again', () => {
  const s = cardScene();
  const { d, collection, card1, label1 } = s;
  const log = [];
  recordBoundary([label1, card1, collection, d.body, d.documentElement], log);
  assert.equal(s.pointerMove(15, 15), true);
  log.length = 0;
  assert.equal(s.pointerMove(900, 500), true);
  // No element at (900,500): out/leave for the whole previous chain, inner to outer.
  const leaves = log.filter((r) => r.type === 'mouseleave').map((r) => r.listener);
  assert.deepEqual(leaves, ['label1', 'card1', 'collection', 'BODY', 'HTML']);
  const pointerOuts = log.filter((r) => r.type === 'pointerout');
  assert.equal(pointerOuts.length, 5, 'pointerout bubbles along the old chain');
  for (const rec of pointerOuts) assert.equal(rec.related, null);
  assert.equal(log.filter((r) => r.type === 'mouseout').length, 5);
  assert.equal(log.filter((r) => r.type === 'mouseenter' || r.type === 'mouseover').length, 0);
  assert.equal(s.bridge.getState().hovered, null);
  assert.equal(label1._hasPseudo('hover'), false);
  assert.equal(card1._hasPseudo('hover'), false);
  // Re-entering the same card fires enter again (hover was reset).
  log.length = 0;
  assert.equal(s.pointerMove(15, 15), true);
  assert.equal(log.filter((r) => r.type === 'mouseenter' && r.listener === 'card1').length, 1);
  assert.equal(log.filter((r) => r.type === 'mouseenter' && r.listener === 'label1').length, 1);
  assert.equal(s.bridge.getState().hovered, label1);
});

test('M1486 H5: repeated pointermoves inside the same deepest target never re-fire enter/over', () => {
  const s = cardScene();
  const { d, collection, card1, label1 } = s;
  const log = [];
  recordBoundary([label1, card1, collection, d.body], log);
  assert.equal(s.pointerMove(15, 15), true);
  log.length = 0;
  for (const [x, y] of [[12, 12], [16, 16], [20, 18], [30, 15], [50, 20]]) {
    assert.equal(s.pointerMove(x, y), true);
  }
  assert.equal(log.length, 0, 'same-target moves dispatch zero boundary events');
  const moves = [];
  label1.addEventListener('pointermove', () => moves.push('pointermove'));
  collection.addEventListener('mousemove', () => moves.push('mousemove'));
  assert.equal(s.pointerMove(24, 14), true);
  assert.deepEqual(moves, ['pointermove', 'mousemove']);
  assert.equal(s.bridge.getState().hovered, label1);
});

function deckSwapScene(bridgeOptions = {}) {
  const d = createVirtualDocument(null);
  d.body.innerHTML = '<div id="title-screen">'
    + '<button id="deck-preview"><span id="deck-preview-label">Deck</span></button>'
    + '</div>'
    + '<div id="deck-screen" hidden>'
    + '<div id="collection">'
    + '<button id="card-goblin" data-card="goblin"><span id="label-goblin">Goblin</span></button>'
    + '<button id="card-knight" data-card="knight"><span id="label-knight">Knight</span></button>'
    + '</div>'
    + '<div id="detail">knight</div>'
    + '</div>';
  const el = (id) => d.getElementById(id);
  const titleRects = new Map([
    [el('title-screen'), rect(0, 0, 1000, 900)],
    [el('deck-preview'), rect(200, 690, 160, 54)],
    [el('deck-preview-label'), rect(220, 700, 120, 30)],
  ]);
  const deckRects = new Map([
    [el('deck-screen'), rect(0, 0, 1000, 900)],
    [el('collection'), rect(0, 600, 600, 250)],
    [el('card-goblin'), rect(240, 690, 120, 80)],
    [el('label-goblin'), rect(250, 700, 90, 24)],
    [el('card-knight'), rect(400, 690, 120, 80)],
    [el('label-knight'), rect(410, 700, 90, 24)],
    [el('detail'), rect(750, 100, 200, 400)],
  ]);
  let active = titleRects;
  const bridge = createAirInputBridge({
    doc: d,
    getLayoutOf: (node) => active.get(node) || null,
    ...bridgeOptions,
  });
  const detail = el('detail');
  el('collection').addEventListener('mouseover', (e) => {
    let cur = e.target;
    while (cur && cur !== el('collection') && cur.nodeType === 1) {
      const card = cur.dataset && cur.dataset.card;
      if (card) {
        detail.textContent = card;
        break;
      }
      cur = cur.parentNode;
    }
  });
  return {
    d,
    bridge,
    el,
    openDeck() {
      el('title-screen').setAttribute('hidden', '');
      el('deck-screen').removeAttribute('hidden');
      active = deckRects;
    },
    pointerDown: (x, y, extra = {}) => bridge.handleInput({
      type: 'pointerdown', x, y, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 1000, ...extra,
    }),
    pointerUp: (x, y, extra = {}) => bridge.handleInput({
      type: 'pointerup', x, y, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 1010, ...extra,
    }),
    mouseDown: (x, y, extra = {}) => bridge.handleInput({
      type: 'mousedown', x, y, button: 0, buttons: 1, timeStamp: 1000, ...extra,
    }),
    mouseUp: (x, y, extra = {}) => bridge.handleInput({
      type: 'mouseup', x, y, button: 0, buttons: 0, timeStamp: 1010, ...extra,
    }),
  };
}

test('M1486 H6: stationary pointer after click — click handler swaps the screen/layout under (280,717), bubbling out/leave from the old button and enter/over on the newly laid-out collection card', () => {
  const s = deckSwapScene();
  const { d, el } = s;
  const titleLabel = el('deck-preview-label');
  const titleButton = el('deck-preview');
  const titleScreen = el('title-screen');
  const deckScreen = el('deck-screen');
  const collection = el('collection');
  const cardGoblin = el('card-goblin');
  const labelGoblin = el('label-goblin');
  const log = [];
  let swapStarted = false;
  const listenerIds = new Map([
    [titleLabel, 'titleLabel'], [titleButton, 'titleButton'], [titleScreen, 'titleScreen'],
    [deckScreen, 'deckScreen'], [collection, 'collection'], [cardGoblin, 'cardGoblin'],
    [labelGoblin, 'labelGoblin'], [d.body, 'BODY'], [d.documentElement, 'HTML'],
  ]);
  for (const [node] of listenerIds) {
    for (const type of BOUNDARY) {
      node.addEventListener(type, (e) => {
        if (!swapStarted) return;
        const targetAlias = listenerIds.get(e.target) || idOf(e.target);
        const relatedAlias = e.relatedTarget ? (listenerIds.get(e.relatedTarget) || idOf(e.relatedTarget)) : null;
        log.push(`${type}:${listenerIds.get(node)}:${targetAlias}:${relatedAlias}:${e.bubbles}:${e.cancelable}`);
      });
    }
  }
  cardGoblin.addEventListener('mouseenter', () => {
    if (swapStarted) {
      cardGoblin._enterCount = (cardGoblin._enterCount || 0) + 1;
    }
  });
  // Handler 1: swap screen + layout synchronously like openDeck() → showScreen('deck') + renderDeck().
  titleButton.addEventListener('click', () => { s.openDeck(); });
  // Handler 2 (same node, registered later): starts capturing from the click-reconcile moment on.
  titleButton.addEventListener('click', () => { swapStarted = true; log.length = 0; });

  assert.equal(s.pointerDown(280, 717), true);
  assert.equal(s.pointerUp(280, 717), true);

  // The deck screen is laid out under the stationary pointer; the delegated over + card enter update detail.
  assert.equal(s.el('detail').textContent, 'goblin');
  assert.equal(cardGoblin._enterCount, 1);
  assert.equal(s.bridge.getState().hovered, labelGoblin);
  assert.equal(labelGoblin._hasPseudo('hover'), true);
  assert.equal(titleLabel._hasPseudo('hover'), false);

  // Exact reconcile sequence: out (old label bubbling) -> mouseout -> leaves inner-to-outer ->
  // enters outer-to-inner -> pointerover bubbling -> mouseover bubbling. Shared ancestors
  // (BODY/HTML) never receive leave/enter and are not re-entered.
  const expected = [
    // pointerout bubble path from old deepest label up through titleButton/titleScreen/body/html
    'pointerout:titleLabel:titleLabel:labelGoblin:true:true',
    'pointerout:titleButton:titleLabel:labelGoblin:true:true',
    'pointerout:titleScreen:titleLabel:labelGoblin:true:true',
    'pointerout:BODY:titleLabel:labelGoblin:true:true',
    'pointerout:HTML:titleLabel:labelGoblin:true:true',
    // mouseout bubble path
    'mouseout:titleLabel:titleLabel:labelGoblin:true:true',
    'mouseout:titleButton:titleLabel:labelGoblin:true:true',
    'mouseout:titleScreen:titleLabel:labelGoblin:true:true',
    'mouseout:BODY:titleLabel:labelGoblin:true:true',
    'mouseout:HTML:titleLabel:labelGoblin:true:true',
    // leaves inner-to-outer on the non-shared part of the old chain
    'pointerleave:titleLabel:titleLabel:labelGoblin:false:false',
    'mouseleave:titleLabel:titleLabel:labelGoblin:false:false',
    'pointerleave:titleButton:titleButton:labelGoblin:false:false',
    'mouseleave:titleButton:titleButton:labelGoblin:false:false',
    'pointerleave:titleScreen:titleScreen:labelGoblin:false:false',
    'mouseleave:titleScreen:titleScreen:labelGoblin:false:false',
    // enters outer-to-inner on the non-shared part of the new chain
    'pointerenter:deckScreen:deckScreen:titleLabel:false:false',
    'mouseenter:deckScreen:deckScreen:titleLabel:false:false',
    'pointerenter:collection:collection:titleLabel:false:false',
    'mouseenter:collection:collection:titleLabel:false:false',
    'pointerenter:cardGoblin:cardGoblin:titleLabel:false:false',
    'mouseenter:cardGoblin:cardGoblin:titleLabel:false:false',
    'pointerenter:labelGoblin:labelGoblin:titleLabel:false:false',
    'mouseenter:labelGoblin:labelGoblin:titleLabel:false:false',
    // pointerover then mouseover bubble from the new deepest label
    'pointerover:labelGoblin:labelGoblin:titleLabel:true:true',
    'pointerover:cardGoblin:labelGoblin:titleLabel:true:true',
    'pointerover:collection:labelGoblin:titleLabel:true:true',
    'pointerover:deckScreen:labelGoblin:titleLabel:true:true',
    'pointerover:BODY:labelGoblin:titleLabel:true:true',
    'pointerover:HTML:labelGoblin:titleLabel:true:true',
    'mouseover:labelGoblin:labelGoblin:titleLabel:true:true',
    'mouseover:cardGoblin:labelGoblin:titleLabel:true:true',
    'mouseover:collection:labelGoblin:titleLabel:true:true',
    'mouseover:deckScreen:labelGoblin:titleLabel:true:true',
    'mouseover:BODY:labelGoblin:titleLabel:true:true',
    'mouseover:HTML:labelGoblin:titleLabel:true:true',
  ];
  assert.deepEqual(log, expected);
  // A follow-up pointermove at the same spot stays silent (already hovered on the new chain).
  log.length = 0;
  assert.equal(s.bridge.handleInput({ type: 'pointermove', x: 280, y: 717, pointerId: 1, pointerType: 'mouse', timeStamp: 1030 }), true);
  assert.deepEqual(log, []);
});

test('M1486 H7: explicit mouse channel click swap also reconciles hover on the stationary pointer', () => {
  const s = deckSwapScene();
  s.el('deck-preview').addEventListener('click', () => { s.openDeck(); });
  assert.equal(s.mouseDown(280, 717), true);
  assert.equal(s.mouseUp(280, 717), true);
  assert.equal(s.el('detail').textContent, 'goblin');
  assert.equal(s.bridge.getState().hovered, s.el('label-goblin'));
});

test('M1486 H8: click handler rebuilding the collection under the stationary pointer re-enters the replacement card', () => {
  const d = createVirtualDocument(null);
  d.body.innerHTML = '<div id="collection">'
    + '<button id="card-old" data-card="old"><span id="label-old">Old</span></button>'
    + '</div><div id="detail">knight</div>';
  const el = (id) => d.getElementById(id);
  const collection = el('collection');
  const oldCard = el('card-old');
  const oldLabel = el('label-old');
  const detail = el('detail');
  // Replacement nodes exist (with layout rects) but are only inserted inside the click handler.
  const newCard = d.createElement('button');
  newCard.id = 'card-new';
  newCard.dataset.card = 'new';
  const newLabel = d.createElement('span');
  newLabel.id = 'label-new';
  newCard.appendChild(newLabel);
  const rects = new Map([
    [collection, rect(0, 0, 400, 200)],
    [oldCard, rect(0, 0, 120, 160)],
    [oldLabel, rect(10, 10, 80, 20)],
    [newCard, rect(0, 0, 120, 160)],
    [newLabel, rect(10, 10, 80, 20)],
    [detail, rect(500, 300, 200, 300)],
  ]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (node) => rects.get(node) || null });
  const overLog = [];
  collection.addEventListener('mouseover', (e) => {
    let cur = e.target;
    while (cur && cur !== collection && cur.nodeType === 1) {
      const card = cur.dataset && cur.dataset.card;
      if (card) { detail.textContent = card; break; }
      cur = cur.parentNode;
    }
    overLog.push([e.target, e.currentTarget, e.relatedTarget]);
  });
  newCard.addEventListener('mouseenter', () => { newCard._enters = (newCard._enters || 0) + 1; });
  oldCard.addEventListener('click', () => {
    collection.innerHTML = '';
    collection.appendChild(newCard);
  });
  bridge.handleInput({ type: 'pointerdown', x: 15, y: 15, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 1000 });
  bridge.handleInput({ type: 'pointerup', x: 15, y: 15, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 1010 });
  // Only the replacement-card over is captured after the click handler ran? Both old and new overs
  // are in overLog; the last one must target the replacement label at the stationary pointer.
  assert.equal(newCard._enters, 1, 'replacement card receives mouseenter under the stationary pointer');
  assert.equal(detail.textContent, 'new');
  assert.equal(bridge.getState().hovered, newLabel);
  const lastOver = overLog[overLog.length - 1];
  assert.equal(lastOver[0], newLabel);
  assert.equal(lastOver[1], collection);
  assert.equal(lastOver[2], oldLabel);
  assert.equal(newLabel._hasPseudo('hover'), true);
});

test('M1486 H9: bridge.reconcileHover() re-evaluates hover after an asynchronous layout change and is idempotent', () => {
  const s = cardScene();
  const { d, collection, card1, label1, card2, label2, rects, bridge } = s;
  // Before any pointer event there is no last pointer position: reconcile is a no-op.
  assert.equal(typeof bridge.reconcileHover, 'function');
  assert.equal(bridge.reconcileHover(), false);
  const log = [];
  recordBoundary([label1, card1, card2, label2, collection, d.body, d.documentElement], log);
  assert.equal(s.pointerMove(15, 15), true);
  log.length = 0;
  // Async re-layout: cards swap places while the pointer stays at (15,15).
  rects.set(card1, rect(200, 0, 120, 160));
  rects.set(label1, rect(210, 10, 80, 20));
  rects.set(card2, rect(0, 0, 120, 160));
  rects.set(label2, rect(10, 10, 80, 20));
  assert.equal(bridge.reconcileHover(), true);
  assert.equal(bridge.getState().hovered, label2);
  assert.equal(s.detail.textContent, 'delegated:card2');
  assert.equal(log.filter((r) => r.type === 'mouseleave' && r.listener === 'card1').length, 1);
  assert.equal(log.filter((r) => r.type === 'mouseenter' && r.listener === 'card2').length, 1);
  assert.equal(log.filter((r) => r.type === 'mouseleave' && r.listener === 'collection').length, 0);
  assert.equal(log.filter((r) => r.type === 'mouseenter' && r.listener === 'collection').length, 0);
  assert.equal(log.filter((r) => r.type === 'mouseover' && r.listener === 'collection')[0].related, 'label1');
  // Second call with unchanged tree is a no-op and dispatches nothing.
  log.length = 0;
  assert.equal(bridge.reconcileHover(), false);
  assert.deepEqual(log, []);
});

test('M1486 H10: click and pointerdown/pointerup without layout change never duplicate hover boundary events', () => {
  const s = cardScene();
  const { d, collection, card1, label1 } = s;
  const log = [];
  recordBoundary([label1, card1, collection, d.body, d.documentElement], log);
  assert.equal(s.pointerDown(15, 15), true);
  assert.equal(s.pointerUp(15, 15), true);
  log.length = 0;
  assert.equal(s.pointerDown(15, 15, { timeStamp: 2000 }), true);
  assert.equal(s.pointerUp(15, 15, { timeStamp: 2010 }), true);
  assert.equal(log.length, 0, 'second click on the same stationary target dispatches zero boundary events');
  assert.equal(s.bridge.reconcileHover(), false);
});

test('M1486 H11: synthesizeHover:false opts out of hover boundary synthesis while click and :hover pseudo tracking still work', () => {
  const s = cardScene({ synthesizeHover: false });
  const { d, collection, card1, label1 } = s;
  const log = [];
  recordBoundary([label1, card1, collection, d.body, d.documentElement], log);
  let clicks = 0;
  label1.addEventListener('click', () => { clicks += 1; });
  assert.equal(s.pointerDown(15, 15), true);
  assert.equal(s.pointerUp(15, 15), true);
  assert.equal(clicks, 1, 'click synthesis is unaffected');
  assert.equal(log.length, 0, 'no hover boundary events when synthesizeHover is false');
  assert.equal(s.bridge.reconcileHover(), false);
  // Pseudo tracking stays live (hover chain still follows the pointer target).
  assert.equal(label1._hasPseudo('hover'), true);
  assert.equal(s.bridge.getState().hovered, label1);
});
