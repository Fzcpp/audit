import test from 'node:test';
import assert from 'node:assert/strict';

import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createFallbackPolicy } from '../../src/fallback-policy/index.mjs';
import {
  compareP0Traces,
  createOptInManager,
  createP0Recorder,
  normalizeP0Events,
} from '../../src/opt-in/index.mjs';
import { extractFragmentSkeleton } from '../../src/reconcile-ir/slot-fragment-bridge.mjs';
import { commitReconcileDecisionToDom } from './helpers/reconcile-committer.mjs';
import { createElement, parseFragmentHtml } from './helpers/virtual-dom.mjs';

function labelTemplate() {
  return {
    templateId: 'r2.hud',
    componentShapeKey: 'shape:r2-hud',
    skeletonElementCount: 2,
    fields: [{ name: 'labelWidth', type: 'f32', default: 0, byteOffset: 0 }],
    slots: [{ name: 'label', type: 'text', fieldName: 'labelWidth', intrinsicWidthIsolation: true }],
  };
}

// ============================================================================
// R2 P1-1: trace.mjs top-level name preservation, attr events & type/kind cleanup
// ============================================================================

test('R2 P1-1: top-level business name preserved on non-attr events (direct & via createP0Recorder), setAttribute/removeAttribute/kind:attr and type/kind aliases canonicalized', () => {
  // ① Business `name` on non-attr event must NOT be deleted or swallowed.
  assert.equal(
    compareP0Traces(
      [{ event: 'card-play', name: 'Knight', cost: 3 }],
      [{ event: 'card-play', name: 'Wizard', cost: 3 }],
    ).pass,
    false,
    'card-play name Knight vs Wizard must differ',
  );
  const rKnight = createP0Recorder();
  rKnight.record('card-play', { name: 'Knight', cost: 3 });
  const rWizard = createP0Recorder();
  rWizard.record('card-play', { name: 'Wizard', cost: 3 });
  assert.equal(rKnight.events[0].name, 'Knight', 'recorder must preserve business name field');
  assert.equal(compareP0Traces(rKnight.events, rWizard.events).pass, false, 'recorded card-play traces must differ');

  // Same business name -> pass true (not a constant-false comparator either).
  const rKnight2 = createP0Recorder();
  rKnight2.record('card-play', { cost: 3, name: 'Knight' });
  assert.equal(compareP0Traces(rKnight.events, rKnight2.events).pass, true);

  // ② Attribute event forms: setAttribute / removeAttribute / kind:'attr' / type:'set-attribute' / attr-remove.
  assert.equal(
    compareP0Traces(
      [{ event: 'setAttribute', name: 'data-hp', value: '10' }],
      [{ event: 'setAttribute', name: 'data-mp', value: '10' }],
    ).pass,
    false,
  );
  assert.equal(
    compareP0Traces(
      [{ event: 'removeAttribute', name: 'data-hp' }],
      [{ event: 'removeAttribute', name: 'data-mp' }],
    ).pass,
    false,
  );
  assert.equal(
    compareP0Traces(
      [{ kind: 'attr', name: 'data-hp', value: '1' }],
      [{ kind: 'attr', name: 'data-mp', value: '1' }],
    ).pass,
    false,
  );
  const kindAttrNorm = normalizeP0Events([{ kind: 'attr', name: 'data-hp', value: '1' }])[0];
  assert.equal(kindAttrNorm.attrName, 'data-hp');
  assert.equal(kindAttrNorm.event, 'attr-write', 'event is canonical attr-write, never attribute name');
  assert.ok(!('name' in kindAttrNorm));
  assert.ok(!('kind' in kindAttrNorm));

  // setAttribute('data-hp') and attr-write with attrName:'data-hp' describe equivalent attribute writes:
  assert.equal(
    compareP0Traces(
      [{ event: 'setAttribute', name: 'data-hp', value: '10' }],
      [{ event: 'attr-write', attrName: 'data-hp', value: '10' }],
    ).pass,
    true,
  );
  assert.equal(
    compareP0Traces(
      [{ event: 'setAttr', name: 'data-hp', value: '10' }],
      [{ type: 'set-attribute', attrName: 'data-hp', value: '10' }],
    ).pass,
    true,
  );
  // Existing attrName is never overwritten by name on attribute events.
  assert.deepEqual(
    normalizeP0Events([{ event: 'setAttribute', attrName: 'data-hp', name: 'decoy', value: '10' }])[0],
    { event: 'attr-write', attrName: 'data-hp', value: '10' },
  );

  // ③ Alias forms: { name: 'click' } == { event: 'click' }; { type:'click', event:'click' } == { event:'click' }.
  assert.deepEqual(
    normalizeP0Events([{ name: 'click', target: 'btn' }])[0],
    normalizeP0Events([{ event: 'click', target: 'btn' }])[0],
  );
  assert.equal(
    compareP0Traces([{ name: 'click', target: 'btn' }], [{ event: 'click', target: 'btn' }]).pass,
    true,
  );
  assert.deepEqual(
    normalizeP0Events([{ type: 'click', event: 'click', target: 'btn' }])[0],
    normalizeP0Events([{ event: 'click', target: 'btn' }])[0],
  );
  assert.equal(
    compareP0Traces([{ type: 'click', event: 'click', target: 'btn' }], [{ event: 'click', target: 'btn' }]).pass,
    true,
  );
  assert.equal(
    compareP0Traces([{ kind: 'click', target: 'btn' }], [{ event: 'click', target: 'btn' }]).pass,
    true,
  );

  // Nested `unit.name` untouched; R1 P1-4 three original probes still return pass:false.
  assert.deepEqual(
    normalizeP0Events([{ event: 'spawn', unit: { name: 'Goblin', hp: 10 } }])[0],
    { event: 'spawn', unit: { name: 'Goblin', hp: 10 } },
  );
  assert.equal(compareP0Traces([{ event: 'set-attribute', attrName: 'data-hp', name: 'hero', value: '10' }], [{ event: 'set-attribute', attrName: 'data-mp', name: 'hero', value: '10' }]).pass, false);
  assert.equal(compareP0Traces([{ event: 'hud-tick', time: '3:00' }], [{ event: 'hud-tick', time: '2:59' }]).pass, false);
  assert.equal(compareP0Traces([{ event: 'hud-tick', state: { time: 10 } }], [{ event: 'hud-tick', state: { time: 999 } }]).pass, false);
});

// ============================================================================
// R2 P1-2: setComponentVisible(key, true) idempotency for foreground pinned components
// ============================================================================

test('R2 P1-2: repeated setComponentVisible(A, true) while still onscreen never unpins or touches M55 policy (only real offscreen unpin resets)', () => {
  let now = 1000;
  const clock = () => now;
  const policy = createFallbackPolicy({ clock, pinDurationMs: 60_000, maxL3PerWindow: 5 });
  const coordinatorCalls = [];
  const wrappedCoordinator = new Proxy(policy, {
    get(target, prop, receiver) {
      if (prop === 'detach' || prop === 'unpinInstance' || prop === 'resetInstance') {
        return (...args) => {
          coordinatorCalls.push(String(prop));
          return target[prop](...args);
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  let irCalls = 0;
  const nativeWrites = [];
  const rt = createRuntime({ templates: [labelTemplate()], clock, advanceProvider: (t) => String(t).length * 10 });
  const manager = createOptInManager({
    runtime: rt,
    clock,
    circuitCoordinator: wrappedCoordinator,
    irApplyFn: () => { irCalls += 1; return { tier: 3, reasonCode: 11, reason: 'L3 fail' }; },
    adapter: {
      writeNative: (host, write) => { nativeWrites.push(write.text); },
      onIrSlotUpdate: () => {},
    },
  });
  manager.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'A',
    host: { id: 'hostA' },
    templateDescriptor: labelTemplate(),
    initialSlotValues: { label: '1234' },
    config: {
      enabled: true,
      enabledGames: ['clash-royale'],
      components: { A: { templateId: 'r2.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } },
    },
  });

  for (let i = 1; i <= 6; i += 1) {
    now += 10;
    manager.applyDomWrite('A', { kind: 'text', slotName: 'label', text: `t${i}` });
  }
  assert.equal(irCalls, 6);
  assert.equal(manager.isPinned('A'), true);
  assert.equal(policy.getState('A').phase, 'open');
  assert.equal(policy.getState('A').l3EventsInWindow, 6);

  // Call setComponentVisible('A', true) TWICE while component never left screen!
  const detachCallsBefore = coordinatorCalls.length;
  for (let k = 0; k < 2; k += 1) {
    const res = manager.setComponentVisible('A', true);
    assert.equal(res.unpinned, false, 'onscreen repeat setVisible(true) must not report unpin');
    assert.equal(res.pinnedL3, true);
    assert.equal(res.remounted, false);
    assert.equal(manager.isPinned('A'), true);
    assert.equal(policy.getState('A').phase, 'open');
    assert.equal(policy.getState('A').l3EventsInWindow, 6);
  }
  assert.equal(coordinatorCalls.length, detachCallsBefore, 'no detach/unpinInstance/resetInstance on idempotent onscreen notification');

  // Immediate DOM write still skips IR attempts (irCalls stays 6)!
  const w = manager.applyDomWrite('A', { kind: 'text', slotName: 'label', text: 'still-pinned' });
  assert.equal(w.pinnedL3, true);
  assert.equal(w.skippedIr, true);
  assert.equal(irCalls, 6, 'IR is never retried after idempotent onscreen setVisible(true)');

  // True offscreen -> onscreen DOES unpin and recover properly (after real offscreen, next IR retry allowed).
  const offRes = manager.setComponentVisible('A', false);
  assert.equal(offRes.pinnedL3, false);
  assert.equal(manager.isPinned('A'), false);
  assert.equal(policy.getState('A'), null, 'offscreen detaches M55 policy instance');

  const onRes = manager.setComponentVisible('A', true);
  assert.equal(onRes.pinnedL3, false);
  assert.equal(onRes.remounted, true);
  assert.equal(manager.isPinned('A'), false);

  // Make IR succeed now to prove L1 path works again after real offscreen recovery:
  const writeAfterRecovery = manager.applyDomWrite('A', { kind: 'text', slotName: 'label', text: 'abcd' });
  // Offscreen replay had mirror text 'still-pinned' width preset, so 'abcd' may go L2; supply L2 callback below or assert non-throw and writeNative fallback intact:
  assert.ok(writeAfterRecovery.tier === 1 || writeAfterRecovery.tier === 2 || writeAfterRecovery.tier === 3);
  assert.equal(writeAfterRecovery.pinnedL3, false);

  // Pure internal pin (no external coordinator) also unaffected by duplicate onscreen:
  const internalMgr = createOptInManager({
    runtime: createRuntime({ templates: [labelTemplate()], clock, advanceProvider: () => 40 }),
    clock,
    overrideMasterSwitch: true,
    irApplyFn: () => { throw new Error('fail'); },
    adapter: { writeNative: () => {} },
  });
  internalMgr.registerComponent({
    gameId: 'boxhead',
    componentKey: 'B',
    host: {},
    templateDescriptor: labelTemplate(),
    config: { mode: 'ir', slots: [{ name: 'label', type: 'text' }] },
  });
  for (let i = 0; i < 6; i += 1) internalMgr.applyDomWrite('B', { kind: 'text', slotName: 'label', text: `z${i}` });
  assert.equal(internalMgr.isPinned('B'), true);
  internalMgr.setComponentVisible('B', true);
  assert.equal(internalMgr.isPinned('B'), true, 'pure internal pin also survives duplicate onscreen notification');
  void nativeWrites;
});

// ============================================================================
// Direct commitReconcileDecisionToDom patch-slots branch coverage (review note blind spot)
// ============================================================================

test('commitReconcileDecisionToDom patch-slots branch: patches exact target text nodes while preserving === identity of parent & untouched siblings and never touches innerHTML', () => {
  const host = createElement('section', { id: 'deck' });
  const initialHtml = '<div class="card rarity-common"><span class="cost">3</span><b class="keep">KEEP</b></div>';
  parseFragmentHtml(initialHtml, host);

  // References to every node BEFORE commit
  const hostRefBefore = host;
  const divBefore = host.children[0];
  const spanBefore = divBefore.children[0];
  const spanTextBefore = spanBefore.children[0];
  const bBefore = divBefore.children[1];
  const bTextBefore = bBefore.children[0];

  const newHtml = '<div class="card rarity-common"><span class="cost">9</span><b class="keep">KEEP</b></div>';
  const skelInfo = extractFragmentSkeleton(newHtml);
  const textSlotInfo = skelInfo.slots.find((s) => s.kind === 'text' && s.value === '9');
  assert.ok(textSlotInfo, 'skeleton has text slot with value 9');
  const decision = {
    action: 'patch-slots',
    newHtml,
    slotUpdates: [
      {
        slotIndexOrName: textSlotInfo.slotIndex,
        slotIndex: textSlotInfo.slotIndex,
        slotName: 'cost',
        name: 'cost',
        kind: 'text',
        value: '9',
        expr: 'cost',
        oldValue: '3',
      },
    ],
  };
  const out = commitReconcileDecisionToDom(host, decision, { kind: 'innerHTML', html: newHtml });
  assert.equal(out.applied, true);
  assert.equal(out.action, 'patch-slots');

  assert.equal(host, hostRefBefore, 'host identity unchanged');
  assert.equal(host.children[0], divBefore, 'div identity unchanged');
  assert.equal(divBefore.children[0], spanBefore, 'span identity unchanged');
  assert.equal(spanBefore.children[0], spanTextBefore, 'text node object identity unchanged (patched in place)');
  assert.equal(spanTextBefore.text, '9', 'target text value updated to 9');
  assert.equal(divBefore.children[1], bBefore, 'untouched <b> sibling identity strictly === unchanged');
  assert.equal(bBefore.children[0], bTextBefore, 'untouched <b> text node identity strictly === unchanged');
  assert.equal(bTextBefore.text, 'KEEP', 'untouched <b> text content still KEEP');
  assert.equal(host.rawInnerHtml, undefined, 'innerHTML was never written (no setInnerHtml call)');
  assert.equal(host.children.length, 1, 'no extra wrapper nodes created');
});

// ============================================================================
// R3 P1-1: non-attr `type` field consumed ONLY when synonymous with `event`
// ============================================================================

test('R3 P1-1: non-attribute business `type` preserved (direct & via recorder), only synonymous type/kind consumed, conflicting type:attr never hidden', () => {
  // ① Business `type` differs between traces -> pass:false; synonymous {type:'click', event:'click'} -> pass:true.
  assert.equal(
    compareP0Traces([{ event: 'attack', type: 'melee' }], [{ event: 'attack', type: 'ranged' }]).pass,
    false,
  );
  assert.equal(
    compareP0Traces([{ type: 'click', event: 'click' }], [{ event: 'click' }]).pass,
    true,
  );
  assert.deepEqual(
    normalizeP0Events([{ type: 'click', event: 'click', target: 'btn' }])[0],
    normalizeP0Events([{ event: 'click', target: 'btn' }])[0],
  );
  // Alias-mapped synonym: type:'text' -> 'text-write' matches event:'text-write'
  assert.equal(compareP0Traces([{ type: 'text', event: 'text-write', text: 'HP 80' }], [{ event: 'text-write', text: 'HP 80' }]).pass, true);

  // ② Recorder must keep business `type` on record(event, { type, ... }):
  const r1 = createP0Recorder();
  r1.record('card-deploy', { type: 'spell', elixir: 4 });
  const r2 = createP0Recorder();
  r2.record('card-deploy', { type: 'troop', elixir: 4 });
  assert.equal(r1.events[0].type, 'spell', 'r1 recorder event must retain type:"spell"');
  assert.equal(r2.events[0].type, 'troop', 'r2 recorder event must retain type:"troop"');
  assert.equal(compareP0Traces(r1.events, r2.events).pass, false, 'spell vs troop deploy must differ');

  const r3 = createP0Recorder();
  r3.record('card-deploy', { type: 'spell', elixir: 4 });
  assert.equal(compareP0Traces(r1.events, r3.events).pass, true, 'identical payload control passes true');

  // ③ Both name and type preserved simultaneously:
  assert.equal(
    compareP0Traces(
      [{ event: 'card-play', type: 'spell', name: 'Fireball' }],
      [{ event: 'card-play', type: 'creature', name: 'Fireball' }],
    ).pass,
    false,
  );
  assert.equal(
    compareP0Traces(
      [{ event: 'card-play', type: 'spell', name: 'Fireball' }],
      [{ event: 'card-play', type: 'spell', name: 'Fireball' }],
    ).pass,
    true,
  );

  // ④ Conflicting type:'attr' + event:'click' must NOT be silently deleted (no false equality with plain click):
  assert.equal(
    compareP0Traces(
      [{ type: 'attr', event: 'click', attrName: 'data-x' }],
      [{ event: 'click', attrName: 'data-x' }],
    ).pass,
    false,
  );
  assert.equal(
    normalizeP0Events([{ type: 'attr', event: 'click', attrName: 'data-x' }])[0].type,
    'attr',
    'conflicting type:"attr" preserved so conflict remains visible',
  );

  // Attribute synonym consumption still works cleanly (no regression of R2):
  assert.deepEqual(
    normalizeP0Events([{ type: 'attr', event: 'attr-write', name: 'data-hp', value: '1' }])[0],
    { event: 'attr-write', attrName: 'data-hp', value: '1' },
  );
});
