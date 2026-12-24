import test from 'node:test';
import assert from 'node:assert/strict';

import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { extractFragmentSkeleton } from '../../src/reconcile-ir/slot-fragment-bridge.mjs';
import {
  createOptInManager,
  createP0Recorder,
  compareP0Traces,
  runDualSimulation,
  snapshotP0Tree,
  collectVisibleTexts,
} from '../../src/opt-in/index.mjs';
import {
  createElement,
  appendChild,
  parseFragmentHtml,
  applyNativeWriteToDom,
  findById,
  dispatchClick,
  interactionSummary,
} from './helpers/virtual-dom.mjs';
import { commitReconcileDecisionToDom } from './helpers/reconcile-committer.mjs';

const CARD_TEMPLATE_HTML = '<div class="card rarity-${rarity}"><span class="cost">${cost}</span><span class="name">${name}</span></div>';
const ITEM_TEMPLATE_HTML = '<div class="item" data-id="${id}"><span class="t">${label}</span></div>';

// Reconcile knownTemplates: single-card template (patch-slots) + keyed item template with explicit key (keyed-reconcile).
const RECONCILE_KNOWN_TEMPLATES = [
  { templateId: 'card-deck-item', html: CARD_TEMPLATE_HTML },
  { templateId: 'item-row', itemTemplate: ITEM_TEMPLATE_HTML, key: 'id' },
];

function hudIrTemplate() {
  return {
    templateId: 'game.hud',
    componentShapeKey: 'shape:game-hud',
    skeletonElementCount: 5,
    fields: [
      { name: 'titleWidth', type: 'f32', default: 0, byteOffset: 0 },
      { name: 'valueWidth', type: 'f32', default: 0, byteOffset: 4 },
      { name: 'barWidth', type: 'f32', default: 0, byteOffset: 8 },
      { name: 'titleContent', type: 'u32', default: 0, byteOffset: 0 },
      { name: 'valueContent', type: 'u32', default: 0, byteOffset: 4 },
      { name: 'barContent', type: 'u32', default: 0, byteOffset: 8 },
    ],
    slots: [
      { name: 'title', type: 'text', fieldName: 'titleWidth', contentFieldName: 'titleContent', intrinsicWidthIsolation: true },
      { name: 'valueText', type: 'text', fieldName: 'valueWidth', contentFieldName: 'valueContent', intrinsicWidthIsolation: true },
      { name: 'hpBar', type: 'progress', fieldName: 'barWidth' },
    ],
  };
}

function createFixtureIrRuntime(clock) {
  return createRuntime({
    templates: [hudIrTemplate()],
    clock,
    advanceProvider: (text) => String(text).length * 8,
  });
}

const COMPONENT_SPECS = [
  { componentKey: 'clashHud', gameId: 'clash-royale', mode: 'ir', domId: 'hud-main' },
  { componentKey: 'boxHud', gameId: 'boxhead', mode: 'ir', domId: 'hud-score' },
  { componentKey: 'deckReconcile', gameId: 'clash-royale', mode: 'reconcile', domId: 'deck-list' },
];

const INITIAL_HTML = {
  clashHud: '<div class="panel"><span class="title">Elixir</span><span class="value">Value1</span><div id="bar-elixir" class="bar" style="width:100%"></div></div>',
  boxHud: '<div class="panel"><span class="title">Score!</span><span class="value">Value0</span><div id="bar-hp" class="bar" style="width:100%"></div></div>',
  deckReconcile: '<div class="card rarity-common"><span class="cost">3</span><span class="name">Knight</span></div>',
};

function componentOptInConfig(globalEnabled, enabledGames, modes) {
  const components = {};
  for (const spec of COMPONENT_SPECS) {
    if (spec.mode === 'ir') {
      components[spec.componentKey] = {
        templateId: 'game.hud',
        mode: modes[spec.componentKey] || 'ir',
        l1Allowed: true,
        fallbackEnabled: true,
        slots: [
          { name: 'title', type: 'text', domKind: 'text', selector: '.title' },
          { name: 'valueText', type: 'text', domKind: 'text', selector: '.value' },
          { name: 'hpBar', type: 'progress', domKind: 'progress', selector: '.bar' },
        ],
      };
    } else {
      components[spec.componentKey] = {
        templateId: 'card-deck',
        mode: modes[spec.componentKey] || 'reconcile',
        knownTemplates: RECONCILE_KNOWN_TEMPLATES,
        fragmentSlotName: spec.componentKey,
        slots: ['cost', 'name'],
      };
    }
  }
  return {
    enabled: globalEnabled,
    enabledGames,
    components,
  };
}

function createSeededRng(seed) {
  let state = seed >>> 0;
  return {
    nextUint() {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return state;
    },
    nextFloat() {
      return this.nextUint() / 0x100000000;
    },
    int(min, max) {
      return min + (this.nextUint() % (max - min + 1));
    },
    pick(arr) {
      return arr[this.int(0, arr.length - 1)];
    },
  };
}

function queryFirstBySelector(root, selector) {
  if (!root) return null;
  if (selector.startsWith('#')) return findById(root, selector.slice(1));
  if (selector.startsWith('.')) {
    const cls = selector.slice(1);
    if (root.type === 'element' && String(root.attrs.class || root.className || '').split(/\s+/).includes(cls)) return root;
  } else if (root.tag === selector) {
    return root;
  }
  for (const child of root.children || []) {
    const found = queryFirstBySelector(child, selector);
    if (found) return found;
  }
  return null;
}

function generateOperationPlan(seed, totalSteps) {
  const rng = createSeededRng(seed);
  const ops = [];
  // Ensure an early deterministic warm-up sequence on deckReconcile so both patch-slots and keyed-reconcile are guaranteed hits.
  ops.push(
    { kind: 'dom-write', componentKey: 'deckReconcile', target: 'deck-list', write: { kind: 'innerHTML', html: '<div class="card rarity-rare"><span class="cost">4</span><span class="name">Archer</span></div>' } },
    { kind: 'dom-write', componentKey: 'deckReconcile', target: 'deck-list', write: { kind: 'innerHTML', html: '<div class="card rarity-epic"><span class="cost">6</span><span class="name">Wizard</span></div>' } },
    { kind: 'dom-write', componentKey: 'deckReconcile', target: 'deck-list', write: { kind: 'innerHTML', html: '<div class="item" data-id="a"><span class="t">Alpha</span></div><div class="item" data-id="b"><span class="t">Beta</span></div>' } },
    { kind: 'dom-write', componentKey: 'deckReconcile', target: 'deck-list', write: { kind: 'innerHTML', html: '<div class="item" data-id="b"><span class="t">Beta2</span></div><div class="item" data-id="c"><span class="t">Gamma</span></div><div class="item" data-id="d"><span class="t">Delta</span></div>' } },
  );

  const rarities = ['common', 'rare', 'epic', 'legendary'];
  const names = ['Knight', 'Archer', 'Golem', 'Wizard'];
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const labels = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Sigma'];

  for (let i = ops.length; i < totalSteps; i += 1) {
    const comp = rng.pick(COMPONENT_SPECS);
    const roll = rng.nextFloat();

    if (roll < 0.14) {
      // Same-length (6-char) text writes: L1-eligible on isolated text slots
      const slotName = rng.pick(['title', 'valueText']);
      const text = slotName === 'title'
        ? rng.pick(['Elixir', 'Knight', 'Archer', 'Crown!', 'Score!'])
        : rng.pick(['Value1', 'Value2', 'Value3', '008800', '004200']);
      ops.push({
        kind: 'slot-write',
        componentKey: comp.componentKey,
        target: comp.domId,
        slotName,
        write: { kind: 'text', slotName, selector: slotName === 'title' ? '.title' : '.value', text },
      });
    } else if (roll < 0.21) {
      const val = rng.int(0, 100) / 100;
      ops.push({
        kind: 'slot-write',
        componentKey: comp.componentKey,
        target: comp.domId,
        slotName: 'hpBar',
        write: { kind: 'progress', slotName: 'hpBar', value: val },
      });
    } else if (roll < 0.34) {
      const kind = rng.pick(['class', 'attr', 'style', 'scroll']);
      let write;
      if (kind === 'class') write = { kind: 'class', className: rng.pick(['panel active', 'panel selected', 'panel', 'panel rarity-epic']) };
      else if (kind === 'attr') write = { kind: 'attr', attrName: 'data-turn', value: String(rng.int(1, 20)) };
      else if (kind === 'style') write = { kind: 'style', prop: 'opacity', value: (rng.int(2, 10) / 10).toFixed(1) };
      else write = { kind: 'scroll', value: rng.int(0, 300) };
      ops.push({ kind: 'dom-write', componentKey: comp.componentKey, target: comp.domId, write });
    } else if (roll < 0.53) {
      // innerHTML writes: deliberately targeted so reconcile mode hits patch-slots AND keyed-reconcile frequently.
      let html;
      if (comp.mode === 'reconcile') {
        const form = rng.nextFloat();
        if (form < 0.48) {
          // Single-card same skeleton -> patch-slots (or noop if identical)
          html = `<div class="card rarity-${rng.pick(rarities)}"><span class="cost">${rng.int(1, 9)}</span><span class="name">${rng.pick(names)}</span></div>`;
        } else if (form < 0.88) {
          // Top-level item lists -> same count = patch-slots, different count / order = keyed-reconcile
          const count = rng.int(2, 4);
          const items = [];
          for (let k = 0; k < count; k += 1) {
            const id = ids[(k + rng.int(0, 2)) % ids.length];
            const label = labels[rng.int(0, labels.length - 1)];
            items.push(`<div class="item" data-id="${id}"><span class="t">${label}</span></div>`);
          }
          if (count >= 3 && items.length > 1) {
            // Occasionally swap to trigger move/remove combos
            const tmp = items[0];
            items[0] = items[items.length - 1];
            items[items.length - 1] = tmp;
          }
          html = items.join('');
        } else {
          // occasional bridge rejection (unsupported svg) -> L3 native fallback
          html = `<div class="icons"><svg viewBox="0 0 10 10"><path d="M0 0L10 10"/></svg><span>${rng.int(1, 3)}</span></div>`;
        }
      } else {
        // IR components: innerHTML falls into L3 native fallback path (bridge reject in ir mode)
        const msg = rng.pick(['Victory!', 'Defeat!', 'Sudden Death', 'Overtime!', 'x3 Elixir!']);
        html = `<div class="banner"><b>${msg}</b><em>${rng.int(1, 99)}</em></div>`;
      }
      ops.push({ kind: 'dom-write', componentKey: comp.componentKey, target: comp.domId, write: { kind: 'innerHTML', html } });
    } else if (roll < 0.62) {
      ops.push({
        kind: 'slot-write',
        componentKey: comp.componentKey,
        target: comp.domId,
        slotName: 'valueText',
        fault: rng.nextFloat() < 0.65,
        write: { kind: 'text', slotName: 'valueText', selector: '.value', text: rng.pick(['0400', '0500', '0600', '0700']) },
      });
    } else if (roll < 0.70) {
      const visible = rng.nextFloat() < 0.75;
      ops.push({ kind: 'visibility', componentKey: comp.componentKey, target: comp.domId, visible });
    } else if (roll < 0.82) {
      const targetSel = comp.mode === 'reconcile' ? rng.pick(['#btn-menu', 'section', 'deck-list']) : rng.pick(['.title', '.value', '#btn-menu', '.bar', 'section']);
      ops.push({ kind: 'click', componentKey: comp.componentKey, target: comp.domId, selector: targetSel });
    } else if (roll < 0.90) {
      const modeChoice = rng.pick(['all-on', 'master-off', 'drop-clash-game', 'comp-off', 'comp-restore']);
      ops.push({ kind: 'config-toggle', modeChoice, componentKey: comp.componentKey });
    } else {
      ops.push({ kind: 'tick', advanceMs: rng.int(5, 450) });
    }
  }
  return ops;
}

function defaultTestSlotMapper(write, ctx) {
  const kind = write.kind;
  if (kind === 'text') {
    if (ctx && ctx.mode && ctx.mode !== 'ir') return null;
    const slotName = write.slotName || (write.selector === '.title' ? 'title' : 'valueText');
    const value = write.text !== undefined ? write.text : String(write.value == null ? '' : write.value);
    return { slotName, slotType: 'text', value, text: value, selector: slotName === 'title' ? '.title' : '.value' };
  }
  if (kind === 'progress') {
    if (ctx && ctx.mode && ctx.mode !== 'ir') return null;
    return { slotName: 'hpBar', slotType: 'progress', value: write.value };
  }
  return null;
}

// Apply `slotUpdates` (already enriched by manager.applySlotUpdates with slotName, slotIndex, kind, value, text, attrName, prop, expr)
// onto virtual DOM nodes located by their real fragment skeleton slot paths (extractFragmentSkeleton(newHtml)).
function applyEnrichedSlotUpdatesToHost(host, slotUpdates, commitCtx, hooks = {}) {
  const decision = commitCtx.decision;
  const info = extractFragmentSkeleton(commitCtx.newHtml || (decision && decision.newHtml) || '');
  for (const update of slotUpdates) {
    if (!update.slotName && update.slotIndex === undefined) throw new Error('slot update missing slotName/slotIndex');
    const slotInfo = info.slots[update.slotIndex];
    const path = slotInfo && slotInfo.path;
    // Resolve node by walking exact element/#text path indices on our virtual DOM:
    const node = resolvePathNode(host, path);
    if (!node) throw new Error(`slot update target not found at path ${path}`);
    if (hooks.corruptValueForSlot && hooks.corruptValueForSlot(update)) {
      applyCorruptedUpdate(node, update);
    } else {
      applyCleanUpdate(node, update);
    }
  }
  return { applied: true, domUpdated: true };
}

function resolvePathNode(root, path) {
  if (!path || path === '/') return root;
  const parts = path.split('/').filter(Boolean);
  let cur = root;
  for (const part of parts) {
    const m = /^([^[\]]+)(?:\[(\d+)\])?$/.exec(part);
    if (!m) return null;
    const tag = m[1].toLowerCase();
    const index = m[2] !== undefined ? Number(m[2]) : 0;
    let seen = 0;
    let next = null;
    for (const child of cur.children || []) {
      const ctag = child.type === 'text' ? '#text' : child.tag;
      if (ctag === tag) {
        if (seen === index) { next = child; break; }
        seen += 1;
      }
    }
    if (!next) return null;
    cur = next;
  }
  return cur;
}

function applyCleanUpdate(node, update) {
  if (update.kind === 'text') {
    node.text = update.text !== undefined ? update.text : String(update.value);
  } else if (update.kind === 'attr' && update.attrName) {
    applyNativeWriteToDom(node, { kind: 'attr', attrName: update.attrName, value: update.value });
  } else if (update.kind === 'class') {
    applyNativeWriteToDom(node, { kind: 'class', className: update.value });
  } else if (update.kind === 'style') {
    applyNativeWriteToDom(node, { kind: 'style', prop: update.prop || update.name, value: update.value });
  } else {
    throw new Error(`unexpected slot update kind '${update.kind}'`);
  }
}

function applyCorruptedUpdate(node, update) {
  if (update.kind === 'text') {
    node.text = 'WRONG-RECONCILE';
  } else if (update.kind === 'class') {
    applyNativeWriteToDom(node, { kind: 'class', className: 'corrupted-class' });
  } else {
    applyNativeWriteToDom(node, { kind: 'attr', attrName: update.attrName || 'data-bad', value: 'CORRUPT' });
  }
}

function runSimulationArm(ops, arm, faultHooks = {}) {
  let now = 1000;
  const clock = () => now;
  const recorder = createP0Recorder();
  const root = createElement('div', { id: 'app-root' });
  const hosts = {};
  const interactionState = { totalClicks: 0, clickLog: [], lastClick: null };

  for (const spec of COMPONENT_SPECS) {
    const host = createElement('section', { id: spec.domId, 'data-game': spec.gameId });
    parseFragmentHtml(INITIAL_HTML[spec.componentKey], host);
    appendChild(root, host);
    hosts[spec.componentKey] = host;
  }
  const menuBtn = createElement('button', { id: 'btn-menu', class: 'btn' });
  applyNativeWriteToDom(menuBtn, { kind: 'text', text: 'Menu' });
  applyNativeWriteToDom(menuBtn, { kind: 'attr', attrName: 'data-toggle', value: 'true' });
  appendChild(root, menuBtn);

  const currentModes = {};
  for (const spec of COMPONENT_SPECS) currentModes[spec.componentKey] = spec.mode;
  let globalEnabled = true;
  let enabledGames = ['clash-royale', 'boxhead'];
  const referenceConfigFor = () => componentOptInConfig(globalEnabled, enabledGames, currentModes);

  let manager = null;
  const traceCounts = { reconcileError: 0, reconcileWrite: 0, reconcileNativeFallback: 0, reconcileNoop: 0 };
  const adapterCallCounts = { applySlotUpdates: 0, onReconcileCommit: 0, onReconcileUpdate: 0 };

  const applyToTarget = (host, write, selectorHint) => {
    const sel = selectorHint || write.selector;
    const target = sel ? (queryFirstBySelector(host, sel) || host) : host;
    applyNativeWriteToDom(target, write);
  };

  const adapter = {
    writeNative: (host, write) => {
      if (faultHooks.dropNativeWrite && faultHooks.dropNativeWrite(host, write)) return undefined;
      applyToTarget(host, write);
    },
    onIrSlotUpdate: (host, payload) => {
      if (payload.tier === 2) {
        applyToTarget(host, payload.write, payload.mapping && payload.mapping.selector);
        return;
      }
      const state = manager.getComponentState(payload.componentKey);
      const rt = manager.runtime;
      const view = rt.getInstanceView(state.handle);
      const tpl = rt.registry.get('game.hud');
      const slot = tpl.slotMap.get(payload.slotName);
      if (!slot) {
        applyToTarget(host, payload.write);
        return;
      }
      // Fixed DOM node per IR slot (never derived from write.selector so wrong-slot mapping is exposed!).
      const slotDomSelector = { title: '.title', valueText: '.value', hpBar: '.bar' }[slot.name];
      if (slot.type === 'text') {
        const idToText = new Map();
        for (const [str, id] of rt.contentIntern) idToText.set(id, str);
        const contentId = view.u32[slot.contentFieldIndex];
        const text = idToText.get(contentId);
        const targetEl = queryFirstBySelector(host, slotDomSelector) || host;
        applyNativeWriteToDom(targetEl, { kind: 'text', text: text !== undefined ? text : '' });
      } else if (slot.type === 'progress') {
        const v = view.f32[slot.fieldIndex];
        applyNativeWriteToDom(host, { kind: 'progress', value: v });
      }
    },
    // Dedicated slotUpdates DOM committer (NOT onIrSlotUpdate with whole HTML strings):
    applySlotUpdates: (host, slotUpdates, commitCtx) => {
      if (faultHooks.disableApplySlotUpdates) return undefined; // undefined is not wired by manager when overridden below
      adapterCallCounts.applySlotUpdates += 1;
      if (faultHooks.throwOnApplySlotUpdates && faultHooks.throwOnApplySlotUpdates(slotUpdates, commitCtx)) {
        throw new Error('injected applySlotUpdates failure');
      }
      if (faultHooks.refuseCommit) return false;
      return applyEnrichedSlotUpdatesToHost(host, slotUpdates, commitCtx, faultHooks);
    },
  };

  const commitOptions = {};
  if (!faultHooks.noOnReconcileCommit && (faultHooks.useOnReconcileCommit || arm === 'candidate')) {
    commitOptions.onReconcileCommit = (commitCtx, decision, write) => {
      adapterCallCounts.onReconcileCommit += 1;
      if (faultHooks.throwOnReconcileCommit) throw new Error('injected onReconcileCommit failure');
      const hostForKey = findHostByComponentKey(hosts, commitCtx.componentKey);
      if (commitCtx.action === 'keyed-reconcile') {
        const res = commitReconcileDecisionToDom(hostForKey, decision, write, faultHooks);
        if (faultHooks.corruptKeyedOps) {
          applyNativeWriteToDom(hostForKey, { kind: 'innerHTML', html: '<div class="corrupted-keyed"><span>WRONG-KEYED</span></div>' });
        }
        return res;
      }
      if (faultHooks.onlyOnReconcileCommit) {
        return applyEnrichedSlotUpdatesToHost(hostForKey, enrichedFromDecision(decision), commitCtx, faultHooks);
      }
      // Return unconfirmed false for patch-slots so manager delegates to dedicated applySlotUpdates hook!
      return false;
    };
  }

  if (arm === 'candidate') {
    const rt = createFixtureIrRuntime(clock);
    manager = createOptInManager({
      runtime: rt,
      clock,
      adapter: faultHooks.disableApplySlotUpdates
        ? { ...adapter, applySlotUpdates: undefined }
        : adapter,
      ...commitOptions,
      onTrace: (ev) => {
        if (ev.event === 'reconcile-write') traceCounts.reconcileWrite += 1;
        else if (ev.event === 'reconcile-noop') traceCounts.reconcileNoop += 1;
        else if (ev.event === 'reconcile-native-fallback') traceCounts.reconcileNativeFallback += 1;
        if (typeof ev.reason === 'string' && ev.reason.startsWith('reconcile-error')) traceCounts.reconcileError += 1;
      },
      slotMapper: (write, ctx) => {
        if (faultHooks.slotMapper) {
          const custom = faultHooks.slotMapper(write, ctx, defaultTestSlotMapper);
          if (custom !== undefined) return custom;
        }
        return defaultTestSlotMapper(write, ctx);
      },
      onL2SetText: () => ({ tier: 2, status: 0, reason: 'l2-set-text' }),
      onL2Delta: () => ({ tier: 2, status: 0, reason: 'l2-delta' }),
      irApplyFn: (ctx, defaultExec) => {
        if (ctx.write && ctx.write.faultToken) {
          return { tier: 3, fallbackL3: true, reason: 'injected-l3-fault', reasonCode: 11 };
        }
        return defaultExec();
      },
    });

    for (const spec of COMPONENT_SPECS) {
      manager.registerComponent({
        gameId: spec.gameId,
        componentKey: spec.componentKey,
        host: hosts[spec.componentKey],
        config: referenceConfigFor(),
        templateDescriptor: spec.mode === 'ir' ? hudIrTemplate() : CARD_TEMPLATE_HTML,
        initialSlotValues: spec.mode === 'ir' ? { title: 'Elixir', valueText: 'Value1' } : undefined,
        initialHtml: INITIAL_HTML[spec.componentKey],
      });
    }
  }

  function recordObservable(stepIndex, label, op, extra = {}) {
    const compSnapshots = {};
    for (const spec of COMPONENT_SPECS) {
      compSnapshots[spec.componentKey] = snapshotP0Tree(hosts[spec.componentKey]);
    }
    recorder.record('p0-step', {
      step: stepIndex,
      label,
      componentKey: op.componentKey || null,
      components: compSnapshots,
      visibleTexts: collectVisibleTexts(root).slice().sort(),
      interaction: interactionSummary(interactionState),
      menuClass: menuBtn.attrs.class || '',
      ...extra,
    });
  }

  for (let stepIndex = 0; stepIndex < ops.length; stepIndex += 1) {
    const op = ops[stepIndex];
    if (op.kind === 'tick') {
      now += op.advanceMs;
      recordObservable(stepIndex, 'tick', op, { tickAdvanced: op.advanceMs });
      continue;
    }
    const spec = COMPONENT_SPECS.find((s) => s.componentKey === op.componentKey);
    const host = hosts[op.componentKey];

    if (op.kind === 'visibility') {
      if (op.visible) delete host.style.display;
      else host.style.display = 'none';
      if (arm === 'candidate') manager.setComponentVisible(op.componentKey, op.visible);
      recordObservable(stepIndex, 'visibility', op, { visible: op.visible });
      continue;
    }

    if (op.kind === 'config-toggle') {
      const mc = op.modeChoice;
      if (mc === 'all-on') {
        globalEnabled = true;
        enabledGames = ['clash-royale', 'boxhead'];
        for (const s of COMPONENT_SPECS) currentModes[s.componentKey] = s.mode;
      } else if (mc === 'master-off') {
        globalEnabled = false;
      } else if (mc === 'drop-clash-game') {
        enabledGames = enabledGames.includes('clash-royale') ? ['boxhead'] : ['clash-royale', 'boxhead'];
      } else if (mc === 'comp-off') {
        currentModes[op.componentKey] = 'off';
      } else if (mc === 'comp-restore') {
        currentModes[op.componentKey] = spec.mode;
      }
      const nextCfg = referenceConfigFor();
      if (arm === 'candidate') manager.setConfig(nextCfg);
      recordObservable(stepIndex, 'config', op, {
        optInActiveForGame: globalEnabled && enabledGames.includes(spec.gameId),
      });
      continue;
    }

    if (op.kind === 'click') {
      let targetEl = queryFirstBySelector(host, op.selector);
      if (!targetEl && op.selector === '#btn-menu') targetEl = menuBtn;
      if (!targetEl && (op.selector === 'section' || op.selector === 'deck-list')) targetEl = host;
      if (!targetEl) targetEl = queryFirstBySelector(root, op.selector);
      if (!targetEl) targetEl = host;
      if (targetEl.attrs['data-toggle'] === 'true') {
        dispatchClick(targetEl, targetEl, interactionState);
      } else {
        const hasActive = targetEl.attrs['data-active'] === 'true';
        applyNativeWriteToDom(targetEl, { kind: 'attr', attrName: 'data-active', value: hasActive ? 'false' : 'true' });
        const baseCls = (targetEl.attrs.class || '').replace(/\s*\bactive\b/g, '').trim();
        applyNativeWriteToDom(targetEl, { kind: 'class', className: hasActive ? baseCls : `${baseCls} active`.trim() });
        interactionState.totalClicks += 1;
        const rec = {
          type: 'click',
          targetId: targetEl.attrs.id || targetEl.tag,
          currentTargetId: targetEl.attrs.id || targetEl.tag,
          defaultPrevented: false,
          detail: 1,
          clickSeq: interactionState.totalClicks,
        };
        interactionState.clickLog.push(rec);
        interactionState.lastClick = rec;
      }
      recordObservable(stepIndex, 'click', op, { selector: op.selector });
      continue;
    }

    if (op.kind === 'dom-write') {
      if (arm === 'candidate') {
        manager.applyDomWrite(op.componentKey, { ...op.write });
      } else {
        applyToTarget(host, op.write);
      }
      recordObservable(stepIndex, 'dom-write', op, { kind: op.write.kind });
      continue;
    }

    if (op.kind === 'slot-write') {
      const write = { ...op.write, faultToken: Boolean(op.fault) };
      if (arm === 'candidate') {
        manager.applyDomWrite(op.componentKey, write);
      } else {
        if (op.slotName === 'hpBar' || write.kind === 'progress') {
          applyNativeWriteToDom(host, { kind: 'progress', value: write.value });
        } else {
          applyToTarget(host, { kind: 'text', text: write.text }, op.selector || (op.slotName === 'title' ? '.title' : '.value'));
        }
      }
      recordObservable(stepIndex, 'slot-write', op, { slotName: op.slotName });
      continue;
    }
  }

  return {
    recorder,
    root,
    hosts,
    manager,
    interactionState,
    traceCounts,
    adapterCallCounts,
    reconcileStats: manager ? manager.getStats().reconcileStats : null,
  };
}

function enrichedFromDecision(decision) {
  return (decision.slotUpdates || []).map((u) => ({
    slotName: u.slotName !== undefined ? u.slotName : u.name,
    slotIndex: u.slotIndex,
    kind: u.kind,
    value: u.value,
    text: u.kind === 'text' ? (u.value == null ? '' : String(u.value)) : undefined,
    attrName: u.attrName,
    prop: u.prop || (u.kind === 'style' ? u.name : undefined),
    expr: u.expr,
  }));
}

function findHostByComponentKey(hosts, key) {
  return hosts[key] || null;
}

test('P0 dual simulation (1500 steps, seed 1592594996): reconcile patch-slots & keyed-reconcile really apply to DOM, zero reconcile-error, 100% trace & DOM match', (t) => {
  const ops = generateOperationPlan(1592594996, 1500);
  assert.equal(ops.length, 1500);

  const ref = runSimulationArm(ops, 'reference');
  const cand = runSimulationArm(ops, 'candidate');

  const cmp = compareP0Traces(ref.recorder.events, cand.recorder.events);
  assert.equal(cmp.totalReference, ops.length);
  assert.equal(cmp.matchedCount, ops.length);
  assert.equal(cmp.passRate, 1);
  assert.equal(cmp.mismatches.length, 0, JSON.stringify(cmp.mismatches.slice(0, 2).map((m) => ({ index: m.index, reason: m.reason })), null, 2));
  assert.equal(cmp.pass, true);

  assert.deepEqual(snapshotP0Tree(cand.root), snapshotP0Tree(ref.root));
  assert.deepEqual(collectVisibleTexts(cand.root).slice().sort(), collectVisibleTexts(ref.root).slice().sort());

  // Hard assertions on reconcile coverage (P1-1 fix):
  const rs = cand.reconcileStats;
  assert.equal(rs.reconcileError, 0, `reconcileError must be 0, got ${JSON.stringify(rs)}`);
  assert.equal(cand.traceCounts.reconcileError, 0);
  assert.ok(rs.patchSlotsApplied > 0, `patchSlotsApplied must be > 0, got ${JSON.stringify(rs)}`);
  assert.ok(rs.keyedReconcileApplied > 0, `keyedReconcileApplied must be > 0, got ${JSON.stringify(rs)}`);
  assert.ok(cand.adapterCallCounts.applySlotUpdates > 0 || cand.adapterCallCounts.onReconcileCommit > 0, 'DOM commit hooks must actually have been called');

  const stats = cand.manager.getStats();
  assert.ok(stats.irApplyCalls > 50, `IR apply calls must be substantial (>50), got ${stats.irApplyCalls}`);
  assert.ok(stats.l1Writes > 20);
  assert.ok(stats.nativeWrites > 100);
  assert.ok(stats.circuitOpened > 0, 'injected L3 faults must have tripped circuit at least once');

  t.diagnostic(`reconcile seed=1592594996 steps=1500 -> patch-slots=${rs.patchSlotsApplied}, keyed-reconcile=${rs.keyedReconcileApplied}, noop=${rs.noopSkipped}, nativeFallback=${rs.nativeFallback}, l3Rejected=${rs.l3Rejected}, reconcileError=${rs.reconcileError}; applySlotUpdatesCalls=${cand.adapterCallCounts.applySlotUpdates}, onReconcileCommitCalls=${cand.adapterCallCounts.onReconcileCommit}`);
});

test('P0 dual simulation across additional deterministic seeds (7 seeds x 1200 steps): reconcile success > 0, reconcileError === 0, 100% trace pass', (t) => {
  const seeds = [1, 42, 1337, 1592594997, 987654321, 0xdeadbeef, 0xc0ffee];
  let totalPatchSlots = 0;
  let totalKeyed = 0;
  let totalNativeFallback = 0;
  let totalNoop = 0;
  for (const seed of seeds) {
    const ops = generateOperationPlan(seed, 1200);
    const ref = runSimulationArm(ops, 'reference');
    const cand = runSimulationArm(ops, 'candidate');
    const cmp = compareP0Traces(ref.recorder.events, cand.recorder.events);
    assert.equal(cand.reconcileStats.reconcileError, 0, `seed ${seed} reconcileError > 0: ${JSON.stringify(cand.reconcileStats)}`);
    assert.equal(cand.traceCounts.reconcileError, 0);
    assert.ok(cand.reconcileStats.patchSlotsApplied > 0, `seed ${seed} patchSlotsApplied = 0`);
    assert.ok(cand.reconcileStats.keyedReconcileApplied > 0, `seed ${seed} keyedReconcileApplied = 0`);
    assert.equal(cmp.pass, true, `seed ${seed} trace mismatch: ${JSON.stringify(cmp.mismatches.slice(0, 1).map((m) => ({ index: m.index, reason: m.reason })))}`);
    assert.equal(cmp.passRate, 1);
    totalPatchSlots += cand.reconcileStats.patchSlotsApplied;
    totalKeyed += cand.reconcileStats.keyedReconcileApplied;
    totalNativeFallback += cand.reconcileStats.nativeFallback;
    totalNoop += cand.reconcileStats.noopSkipped;
    t.diagnostic(`seed=${seed} steps=1200 -> patch-slots=${cand.reconcileStats.patchSlotsApplied}, keyed-reconcile=${cand.reconcileStats.keyedReconcileApplied}, nativeFallback=${cand.reconcileStats.nativeFallback}, reconcileError=${cand.reconcileStats.reconcileError}, passRate=${cmp.passRate}`);
  }
  t.diagnostic(`7 extra seeds x 1200 steps (8400 steps total) reconcile totals -> patch-slots=${totalPatchSlots}, keyed-reconcile=${totalKeyed}, noop=${totalNoop}, nativeFallback=${totalNativeFallback}, reconcileError=0`);
});

test('P0 reconcile negative controls: (A) wrong IR slot patch value caught immediately; (B) commit hook throwing falls back to native write, never fakes tier 1', () => {
  const ops = generateOperationPlan(24680, 800);
  const ref = runSimulationArm(ops, 'reference');
  const good = runSimulationArm(ops, 'candidate');
  assert.equal(compareP0Traces(ref.recorder.events, good.recorder.events).pass, true);
  assert.ok(good.reconcileStats.patchSlotsApplied + good.reconcileStats.keyedReconcileApplied > 0);

  // Negative control A: deliberately write wrong text into slot updates -> compareP0Traces must detect mismatch.
  const badPatch = runSimulationArm(ops, 'candidate', {
    corruptValueForSlot: (update) => update.kind === 'text',
  });
  const cmpA = compareP0Traces(ref.recorder.events, badPatch.recorder.events);
  assert.equal(cmpA.pass, false, 'wrong reconcile slot patch must NOT pass');
  assert.ok(cmpA.mismatches.length > 0);
  assert.ok(cmpA.mismatches[0].index >= 0);
  assert.equal(cmpA.passRate < 1, true);

  // Negative control B1: commit callback throws -> manager falls back to native write; DOM still matches reference!
  const throwing = runSimulationArm(ops, 'candidate', {
    throwOnApplySlotUpdates: () => true,
  });
  const cmpB1 = compareP0Traces(ref.recorder.events, throwing.recorder.events);
  assert.equal(cmpB1.pass, true, 'native fallback after applySlotUpdates throw must preserve DOM behavior');
  assert.equal(throwing.reconcileStats.reconcileError > 0, true);
  assert.ok(throwing.reconcileStats.nativeFallback > 0);
  // Non-fallback patchSlotsApplied drops (all card patch-slots fail), proving thrown commits are NOT counted as tier 1 success:
  assert.equal(throwing.reconcileStats.patchSlotsApplied, 0);

  // Negative control B2: commit callback explicitly returns { applied: false } -> unconfirmed -> falls back to native write.
  const refused = runSimulationArm(ops, 'candidate', {
    refuseCommit: () => true,
  });
  assert.equal(compareP0Traces(ref.recorder.events, refused.recorder.events).pass, true);
  assert.ok(refused.reconcileStats.nativeFallback > 0);

  // Negative control C: corrupt keyed-reconcile op application (simulate buggy keyed committer) -> trace catches DOM divergence.
  const buggyKeyed = runSimulationArm(ops, 'candidate', {
    corruptKeyedOps: true,
  });
  const cmpC = compareP0Traces(ref.recorder.events, buggyKeyed.recorder.events);
  assert.equal(cmpC.pass, false, 'buggy keyed reconcile commit must be caught by trace comparison');
});

test('Negative control L1 (wrong IR slot mapping) and L3 (dropped native fallback write) remain caught', () => {
  const l1Ops = [];
  for (let i = 0; i < 40; i += 1) {
    l1Ops.push({
      kind: 'slot-write',
      componentKey: 'clashHud',
      target: 'hud-main',
      selector: '.title',
      slotName: 'title',
      write: { kind: 'text', slotName: 'title', selector: '.title', text: i % 2 === 0 ? 'Knight' : 'Elixir' },
    });
  }
  const refL1 = runSimulationArm(l1Ops, 'reference');
  const badL1 = runSimulationArm(l1Ops, 'candidate', {
    slotMapper: (write, ctx, defaultMapper) => {
      if (write.kind === 'text' && write.slotName === 'title') {
        return { slotName: 'valueText', slotType: 'text', value: write.text, text: write.text };
      }
      return defaultMapper(write, ctx);
    },
  });
  const cmpL1 = compareP0Traces(refL1.recorder.events, badL1.recorder.events);
  assert.equal(cmpL1.pass, false);
  assert.equal(cmpL1.mismatches[0].index, 0);

  const l3Ops = [
    { kind: 'dom-write', componentKey: 'clashHud', target: 'hud-main', write: { kind: 'innerHTML', html: '<p>native-one</p>' } },
    { kind: 'dom-write', componentKey: 'clashHud', target: 'hud-main', write: { kind: 'class', className: 'panel focus' } },
    { kind: 'dom-write', componentKey: 'clashHud', target: 'hud-main', write: { kind: 'innerHTML', html: '<p>native-two</p>' } },
    { kind: 'dom-write', componentKey: 'boxHud', target: 'hud-score', write: { kind: 'innerHTML', html: '<p>native-three</p>' } },
  ];
  const refL3 = runSimulationArm(l3Ops, 'reference');
  const dropped = runSimulationArm(l3Ops, 'candidate', {
    dropNativeWrite: (host, write) => write.kind === 'innerHTML' && write.html === '<p>native-two</p>',
  });
  const cmpL3 = compareP0Traces(refL3.recorder.events, dropped.recorder.events);
  assert.equal(cmpL3.pass, false);
  assert.equal(cmpL3.mismatches[0].index, 2);
});

test('compareP0Traces exact edge cases: empty traces, unequal lengths, field diffs, strictOrder, tolerant fields, timing keys', () => {
  assert.deepEqual(compareP0Traces([], []), { pass: true, matchedCount: 0, totalReference: 0, mismatches: [], passRate: 1 });
  assert.equal(compareP0Traces([], [{ event: 'a' }]).pass, false);
  assert.equal(compareP0Traces([{ event: 'a' }], []).mismatches[0].index, 0);
  assert.equal(compareP0Traces([{ event: 'a' }], []).mismatches[0].actual, undefined);

  const strictRef = [{ event: 'click', id: 'a' }, { event: 'click', id: 'b' }];
  const strictCand = [{ event: 'click', id: 'b' }, { event: 'click', id: 'a' }];
  assert.equal(compareP0Traces(strictRef, strictCand).pass, false);
  assert.equal(compareP0Traces(strictRef, strictCand, { strictOrder: false }).pass, true);

  // Performance timing keys ignored by default; timestamps ignored only when opted in
  const perfA = [{ event: 'click', target: 'btn', frameMs: 5, syncMs: 3, wallToSettled: 40, drawMs: 2, timestamp: 100 }];
  const perfB = [{ event: 'click', target: 'btn', frameMs: 99, syncMs: 33, wallToSettled: 140, drawMs: 22, timestamp: 100 }];
  assert.equal(compareP0Traces(perfA, perfB).pass, true);
  assert.equal(compareP0Traces(perfA, [{ ...perfB[0], timestamp: 999 }]).pass, false, 'timestamp preserved by default');
  assert.equal(compareP0Traces(perfA, [{ ...perfB[0], timestamp: 999 }], { ignoreTimestampFields: true }).pass, true);

  // Recorder helpers
  const recA = createP0Recorder({ ignoreTimestampFields: true });
  recA.record('click', { target: 'btn', timestamp: 10, frameMs: 5.3 });
  recA.recordMount('card-1', { mode: 'ir', timestamp: 11 });
  recA.recordAssertion('hud-visible', true);
  recA.recordDomSnapshot('card-1', parseFragmentHtml('<div><span>HP 80</span></div>').children[0]);

  const recB = createP0Recorder({ ignoreTimestampFields: true });
  recB.record({ event: 'click', target: 'btn', frameMs: 99.1 });
  recB.recordMount('card-1', { mode: 'ir' });
  recB.recordAssertion('hud-visible', true);
  recB.recordDomSnapshot('card-1', parseFragmentHtml('<div><span>HP 80</span></div>').children[0]);

  assert.equal(recA.length, 4);
  assert.equal(compareP0Traces(recA.events, recB.events).pass, true);
  assert.deepEqual(recA.componentStates(), { 'card-1': { mounted: true, visible: true, mode: 'ir' } });
  recA.clear();
  assert.equal(recA.length, 0);
});

test('runDualSimulation harness produces pass=true for matching arms and pass=false with exact diff for diverging arms', () => {
  const ops = generateOperationPlan(424242, 600);
  const sim = runDualSimulation({
    operations: ops,
    compareState: true,
    runReference: ({ operations }) => {
      const r = runSimulationArm(operations, 'reference');
      return { events: r.recorder.events, state: { dom: snapshotP0Tree(r.root), clicks: r.interactionState.totalClicks } };
    },
    runCandidate: ({ operations }) => {
      const r = runSimulationArm(operations, 'candidate');
      return { events: r.recorder.events, state: { dom: snapshotP0Tree(r.root), clicks: r.interactionState.totalClicks } };
    },
  });
  assert.equal(sim.pass, true, JSON.stringify(sim.traceComparison.mismatches.slice(0, 1)));
  assert.equal(sim.passRate, 1);
  assert.equal(sim.stateComparison.pass, true);

  const recRef2 = createP0Recorder();
  const recCand2 = createP0Recorder();
  const dualFail = runDualSimulation({
    operations: [1, 2, 3],
    referenceRecorder: recRef2,
    candidateRecorder: recCand2,
    runReference: ({ operations, emit }) => { for (const n of operations) emit('step', { n }); return { n: 6 }; },
    runCandidate: ({ operations, emit }) => {
      for (const n of operations) emit('step', { n: n === 3 ? 99 : n });
      return { n: 105 };
    },
    compareState: true,
  });
  assert.equal(dualFail.pass, false);
  assert.equal(dualFail.stateComparison.pass, false);
  assert.equal(dualFail.traceComparison.pass, false);
  assert.equal(dualFail.traceComparison.mismatches[0].index, 2);
});

test('P0 dual simulation standalone commit-hook contracts: applySlotUpdates-only AND onReconcileCommit-only both pass 1500 steps with non-zero real reconcile commits', (t) => {
  for (const [label, hooks] of [
    ['applySlotUpdates-only (no onReconcileCommit)', { noOnReconcileCommit: true }],
    ['onReconcileCommit-only (no applySlotUpdates)', { onlyOnReconcileCommit: true, disableApplySlotUpdates: true }],
  ]) {
    const ops = generateOperationPlan(777777, 1500);
    const ref = runSimulationArm(ops, 'reference');
    const cand = runSimulationArm(ops, 'candidate', hooks);
    const cmp = compareP0Traces(ref.recorder.events, cand.recorder.events);
    assert.equal(cand.reconcileStats.reconcileError, 0, `${label}: reconcileError`);
    assert.ok(cand.reconcileStats.patchSlotsApplied + cand.reconcileStats.keyedReconcileApplied > 0, `${label}: non-zero real reconcile commits`);
    assert.equal(cmp.pass, true, `${label}: trace mismatch ${JSON.stringify(cmp.mismatches.slice(0, 1).map((m) => m.reason))}`);
    assert.equal(cmp.passRate, 1);
    t.diagnostic(`${label}: patch-slots=${cand.reconcileStats.patchSlotsApplied}, keyed-reconcile=${cand.reconcileStats.keyedReconcileApplied}, nativeFallback=${cand.reconcileStats.nativeFallback}, passRate=${cmp.passRate}`);
  }
});

test('reconcile noop branch (same innerHTML twice) skips DOM commit and leaves DOM/lastHtml unchanged', () => {
  const initialHtml = INITIAL_HTML.deckReconcile;
  let nativeWriteCount = 0;
  const host = createElement('section', { id: 'deck-list' });
  parseFragmentHtml(initialHtml, host);
  const manager = createOptInManager({
    adapter: {
      writeNative: (h, w) => { nativeWriteCount += 1; applyNativeWriteToDom(h, w); },
      onIrSlotUpdate: () => { throw new Error('must not be called on noop'); },
    },
  });
  manager.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'deckReconcile',
    host,
    config: componentOptInConfig(true, ['clash-royale', 'boxhead'], { deckReconcile: 'reconcile' }),
    templateDescriptor: CARD_TEMPLATE_HTML,
    initialHtml,
  });
  const out = manager.applyDomWrite('deckReconcile', { kind: 'innerHTML', html: initialHtml });
  assert.equal(out.tier, 1);
  assert.equal(out.action, 'noop');
  assert.equal(nativeWriteCount, 0);
  assert.equal(manager.getStats().reconcileStats.noopSkipped, 1);
});
