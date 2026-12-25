import test from 'node:test';
import assert from 'node:assert/strict';

import { createRuntime } from '../../src/runtime/slots-update.mjs';
import {
  validateOptInConfig,
  resolveComponentOptIn,
  isOptInEnabledForGame,
  createOptInManager,
} from '../../src/opt-in/index.mjs';

// M154 adversarial regression: config validation honesty + slot admission.
// Every test here must FAIL on the pre-fix code (先红) and pass after the fix (后绿).
// It pins: forged-normalized bypass, prototype-pollution component keys,
// root explicit-override crash, inline-config unknown-key silence,
// options whitelist widening, and the engine-supported slot-type surface.

function textTemplate() {
  return {
    templateId: 't.hud',
    componentShapeKey: 'shape:t-hud',
    skeletonElementCount: 1,
    fields: [{ name: 'labelWidth', type: 'f32', default: 0, byteOffset: 0 }, { name: 'labelContent', type: 'u32', default: 0, byteOffset: 4 }],
    slots: [{ name: 'label', type: 'text', fieldName: 'labelWidth', contentFieldName: 'labelContent', intrinsicWidthIsolation: true }],
  };
}

function createMgr(extra = {}) {
  const rt = createRuntime({ templates: [textTemplate()], advanceProvider: () => 10 });
  return createOptInManager({
    runtime: rt,
    adapter: { writeNative: () => {}, onIrSlotUpdate: () => {} },
    ...extra,
  });
}

test('M154 forged deep-frozen configs must not bypass the game whitelist or slot-type validation', () => {
  const forgedUnknownGame = Object.freeze({
    version: 1,
    enabled: true,
    enabledGames: Object.freeze(['evil-game']),
    components: Object.freeze({
      w: Object.freeze({ templateId: 't', mode: 'ir', slots: Object.freeze([Object.freeze({ name: 'label', type: 'text' })]) }),
    }),
  });
  assert.equal(isOptInEnabledForGame(forgedUnknownGame, 'evil-game'), false);
  const denied = resolveComponentOptIn(forgedUnknownGame, 'evil-game', 'w');
  assert.equal(denied.enabled, false);
  assert.equal(denied.engaged, false);
  assert.equal(denied.mode, 'off');

  const forgedBadSlot = Object.freeze({
    version: 1,
    enabled: true,
    enabledGames: Object.freeze(['boxhead']),
    components: Object.freeze({
      w: Object.freeze({ templateId: 't', mode: 'ir', slots: Object.freeze([Object.freeze({ name: 's', type: 'banana' })]) }),
    }),
  });
  const bad = resolveComponentOptIn(forgedBadSlot, 'boxhead', 'w');
  assert.equal(bad.enabled, false);
  assert.equal(bad.mode, 'off');
  assert.equal(bad.reason, 'invalid-config');

  // A forged config claiming IR mode with zero slots must also be denied.
  const forgedEmptySlots = Object.freeze({
    version: 1,
    enabled: true,
    enabledGames: Object.freeze(['boxhead']),
    components: Object.freeze({
      w: Object.freeze({ templateId: 't', mode: 'ir', slots: Object.freeze([]) }),
    }),
  });
  assert.equal(resolveComponentOptIn(forgedEmptySlots, 'boxhead', 'w').enabled, false);

  // Positive control: a genuinely validated config still resolves engaged.
  const genuine = validateOptInConfig({
    enabled: true,
    enabledGames: ['boxhead'],
    components: { w: { templateId: 't', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } },
  });
  assert.equal(isOptInEnabledForGame(genuine, 'boxhead'), true);
  assert.equal(resolveComponentOptIn(genuine, 'boxhead', 'w').engaged, true);
});

test('M154 validateOptInConfig rejects __proto__/constructor/prototype component keys instead of silently swallowing or leaking', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const raw = JSON.parse(
      `{"version":1,"enabled":true,"enabledGames":["boxhead"],"components":{${JSON.stringify(key)}:{"templateId":"t","mode":"ir","slots":["label"]}}}`,
    );
    assert.throws(() => validateOptInConfig(raw), new RegExp(key));
    assert.equal({}.polluted, undefined);
    assert.equal(Object.getPrototypeOf({}).polluted, undefined);
  }
  // The disabled shorthand must not resurrect the key through the prototype either.
  const off = JSON.parse('{"version":1,"enabled":true,"enabledGames":["boxhead"],"components":{"__proto__":false}}');
  assert.throws(() => validateOptInConfig(off), /__proto__/);
});

test('M154 root config with explicit enabled:false + overrideMasterSwitch engages (or bypasses) without throwing', () => {
  // Manager-level override rescues an explicit root enabled:false for a whitelisted IR component.
  const mgrOverride = createMgr({ overrideMasterSwitch: true });
  const reg = mgrOverride.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'w',
    host: {},
    templateDescriptor: textTemplate(),
    config: {
      enabled: false,
      enabledGames: ['clash-royale'],
      components: { w: { templateId: 't.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } },
    },
  });
  assert.equal(reg.engaged, true);
  assert.equal(reg.reason, 'explicit-override');

  // Per-call override behaves the same without the manager-level flag.
  const mgrPerCall = createMgr();
  const regPerCall = mgrPerCall.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'w',
    host: {},
    templateDescriptor: textTemplate(),
    overrideMasterSwitch: true,
    config: {
      enabled: false,
      enabledGames: ['clash-royale'],
      components: { w: { templateId: 't.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } },
    },
  });
  assert.equal(regPerCall.engaged, true);

  // Component explicitly mode:'off' stays off even under override (no silent enable).
  const mgrOff = createMgr({ overrideMasterSwitch: true });
  const regOff = mgrOff.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'w',
    host: {},
    templateDescriptor: textTemplate(),
    config: {
      enabled: false,
      enabledGames: ['clash-royale'],
      components: { w: { templateId: 't.hud', mode: 'off', slots: [] } },
    },
  });
  assert.equal(regOff.engaged, false);
  assert.equal(regOff.mode, 'off');

  // Game outside enabledGames stays off even under override.
  const mgrGameOff = createMgr({ overrideMasterSwitch: true });
  const regGameOff = mgrGameOff.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'w',
    host: {},
    templateDescriptor: textTemplate(),
    config: {
      enabled: false,
      enabledGames: ['boxhead'],
      components: { w: { templateId: 't.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } },
    },
  });
  assert.equal(regGameOff.engaged, false);
  assert.equal(regGameOff.reason, 'opt-in-disabled');

  // Without override, explicit root enabled:false bypasses (existing contract, pinned here).
  const mgrPlain = createMgr();
  const regPlain = mgrPlain.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'w',
    host: {},
    templateDescriptor: textTemplate(),
    config: {
      enabled: false,
      enabledGames: ['clash-royale'],
      components: { w: { templateId: 't.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } },
    },
  });
  assert.equal(regPlain.engaged, false);
  assert.equal(regPlain.mode, 'off');
});

test('M154 inline component configs must not be silently enabled past unknown keys or alien game ids', () => {
  const attempts = [
    [{ optInEnabled: false }, /optInEnabled/],
    [{ gameId: 'fruit-ninja' }, /gameId/],
    [{ enabledGamez: ['fruit-ninja'] }, /enabledGamez/],
    [{ budget: { maxL3PerWindow: 'lots' } }, /budget/],
    [{ slots: [{ name: 'pic', type: 'image' }] }, /image/],
  ];
  for (const [extra, pattern] of attempts) {
    const mgr = createMgr({ config: { enabled: true } });
    assert.throws(
      () => mgr.registerComponent({
        gameId: 'clash-royale',
        componentKey: 'w',
        host: {},
        templateDescriptor: textTemplate(),
        config: { mode: 'ir', slots: [{ name: 'label', type: 'text' }], ...extra },
      }),
      pattern,
    );
    assert.equal(mgr.engagedCount, 0);
  }

  // String-typed enabledGames inside inline config stays a hard type error (already true; pinned).
  const mgrStr = createMgr({ config: { enabled: true } });
  assert.throws(
    () => mgrStr.registerComponent({
      gameId: 'clash-royale',
      componentKey: 'w',
      host: {},
      templateDescriptor: textTemplate(),
      config: { mode: 'ir', slots: [{ name: 'label', type: 'text' }], enabledGames: 'clash-royale' },
    }),
    /array/,
  );
});

test('M154 validateOptInConfig requires options to be a plain object; malformed options never widen the default whitelist', () => {
  const cfg = { enabled: true, enabledGames: ['metro-dash'], components: {} };
  for (const badOptions of ['boxhead', ['boxhead'], 42, null, () => {}]) {
    assert.throws(() => validateOptInConfig(cfg, badOptions), /options/);
  }
  // A plain-object options without allowedGames still uses the default whitelist.
  assert.deepEqual(validateOptInConfig(cfg, {}).enabledGames, ['metro-dash']);
});

test('M154 slot admission: engine-unsupported image type is rejected at validation; text/progress/state/visibility stay admitted', () => {
  const withSlot = (slot) => ({
    enabled: true,
    enabledGames: ['boxhead'],
    components: { w: { templateId: 't', mode: 'ir', slots: [slot] } },
  });
  assert.throws(() => validateOptInConfig(withSlot({ name: 'pic', type: 'image' })), /image/);
  for (const type of ['text', 'progress', 'state', 'visibility']) {
    assert.doesNotThrow(() => validateOptInConfig(withSlot({ name: 's', type })));
  }
  assert.doesNotThrow(() => validateOptInConfig(withSlot('bareStringSlot')));
});

test('M154 alias collisions are rejected instead of silently picking one side', () => {
  // enabled + optInEnabled disagreeing must not silently resolve.
  assert.throws(
    () => validateOptInConfig({ enabled: false, optInEnabled: true, enabledGames: ['boxhead'], components: {} }),
    /optInEnabled/,
  );
  assert.throws(
    () => validateOptInConfig({ enabled: true, optInEnabled: false, enabledGames: ['boxhead'], components: {} }),
    /optInEnabled/,
  );
  // version + schemaVersion disagreeing must not silently resolve.
  assert.throws(
    () => validateOptInConfig({ version: 1, schemaVersion: 99, enabled: true, enabledGames: ['boxhead'], components: {} }),
    /schemaVersion/,
  );
  // Unknown game + root gameId both naming (already rejected; pinned).
  assert.throws(
    () => validateOptInConfig({ enabled: true, enabledGames: ['boxhead'], gameId: 'evil-game', components: {} }),
    /unknown game id/,
  );
});

test('M154 config validation does not freeze caller-owned nested objects (stateMap / knownTemplates stay caller-owned)', () => {
  const stateMap = { idle: 0, active: 1 };
  const knownTemplates = [{ templateId: 'x', html: '<div/>' }];
  const cfg = validateOptInConfig({
    enabled: true,
    enabledGames: ['boxhead'],
    components: {
      a: { templateId: 't', mode: 'ir', slots: [{ name: 'st', type: 'state', stateMap }] },
      b: { templateId: 't', mode: 'reconcile', slots: [], knownTemplates },
    },
  });
  assert.equal(Object.isFrozen(stateMap), false);
  assert.equal(Object.isFrozen(knownTemplates), false);
  assert.equal(Object.isFrozen(knownTemplates[0]), false);
  // ...while the validated view itself is still deeply frozen.
  assert.ok(Object.isFrozen(cfg));
  assert.ok(Object.isFrozen(cfg.components.a.slots[0].stateMap));
  assert.ok(Object.isFrozen(cfg.components.b.knownTemplates));
  // Caller can still mutate their own objects afterwards without corrupting the validated view.
  stateMap.active = 99;
  knownTemplates[0].html = '<span/>';
  assert.equal(cfg.components.a.slots[0].stateMap.active, 1);
  assert.equal(cfg.components.b.knownTemplates[0].html, '<div/>');
});

// --- M154 R1 review P2 regressions -------------------------------------------

function deepFreezeConfig(value) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreezeConfig(value[key]);
    Object.freeze(value);
  }
  return value;
}

test('M154-R1 P2-1 forged deep-frozen configs with unknown root key / duplicate slot / bad budget / slot unknown key / incompatible domKind must not engage', () => {
  const baseSlot = { name: 'label', type: 'text' };
  const forgedVariants = [
    // Unknown root key on an otherwise valid normalized shape.
    {
      version: 1, enabled: true, enabledGames: ['boxhead'], surprise: true,
      components: { w: { templateId: 't', mode: 'ir', slots: [baseSlot] } },
    },
    // Duplicate slot names inside one component.
    {
      version: 1, enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [{ name: 'label', type: 'text' }, { name: 'label', type: 'text' }] } },
    },
    // Invalid budget shape.
    {
      version: 1, enabled: true, enabledGames: ['boxhead'], budget: { maxL3PerWindow: 'lots' },
      components: { w: { templateId: 't', mode: 'ir', slots: [baseSlot] } },
    },
    // Unknown slot key.
    {
      version: 1, enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [{ name: 'label', type: 'text', banana: true }] } },
    },
    // domKind/type incompatibility: text slot with domKind 'progress'.
    {
      version: 1, enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [{ name: 'label', type: 'text', domKind: 'progress' }] } },
    },
  ];
  for (const forged of forgedVariants) {
    deepFreezeConfig(forged);
    const res = resolveComponentOptIn(forged, 'boxhead', 'w');
    assert.equal(res.enabled, false, `forged config must not resolve enabled: ${JSON.stringify(forged)}`);
    assert.equal(res.engaged, false);
    assert.equal(res.mode, 'off');
    assert.equal(res.reason, 'invalid-config');
    assert.equal(isOptInEnabledForGame(forged, 'boxhead'), false);
  }
});

test('M154-R1 P2-2 object-form knownTemplates inner entries must not be frozen in the caller object', () => {
  const kt = { a: { templateId: 'x' }, b: { templateId: 'y' } };
  const cfg = validateOptInConfig({
    enabled: true,
    enabledGames: ['boxhead'],
    components: { w: { templateId: 't', mode: 'reconcile', slots: [], knownTemplates: kt } },
  });
  assert.equal(Object.isFrozen(kt), false);
  assert.equal(Object.isFrozen(kt.a), false);
  assert.equal(Object.isFrozen(kt.b), false);
  assert.ok(Object.isFrozen(cfg.components.w.knownTemplates));
  assert.ok(Object.isFrozen(cfg.components.w.knownTemplates.a));
  assert.ok(Object.isFrozen(cfg.components.w.knownTemplates.b));
  kt.a.templateId = 'changed-by-caller';
  assert.equal(cfg.components.w.knownTemplates.a.templateId, 'x');
});

test('M154-R1 P2-3 unknown options keys must be rejected, not silently ignored', () => {
  const cfg = { enabled: true, enabledGames: ['boxhead'], components: {} };
  assert.throws(() => validateOptInConfig(cfg, { surprise: 1 }), /surprise/);
  assert.throws(() => validateOptInConfig(cfg, { allowedGames: ['boxhead'], surprise: 1 }), /surprise/);
  // resolve/isEnabled must fail closed on unknown options keys.
  const good = validateOptInConfig(cfg);
  assert.equal(resolveComponentOptIn(good, 'boxhead', 'w', { surprise: 1 }).enabled, false);
  assert.equal(isOptInEnabledForGame(good, 'boxhead', { surprise: 1 }), false);
  // Known key still works.
  assert.doesNotThrow(() => validateOptInConfig(cfg, { allowedGames: ['boxhead'] }));
});

test('M154-R2 P2-1 forged configs with out-of-domain slot field values must not engage (fallback parity with validateSlotSpec)', () => {
  const badSlots = [
    { name: 'label', type: 'text', index: -1 },
    { name: 'label', type: 'text', index: 1.5 },
    { name: 'label', type: 'text', width: -5 },
    { name: 'label', type: 'text', width: 0 },
    { name: 'label', type: 'text', fixedWidth: 'yes' },
    { name: 'label', type: 'text', stateMap: { a: -1 } },
    { name: 'label', type: 'text', stateMap: { a: 0x100000000 } },
    { name: 'label', type: 'text', valueMap: { a: -2 } },
    { name: 'label', type: 'text', attrName: '' },
    { name: 'label', type: 'text', prop: 42 },
    { name: 'label', type: 'text', property: '' },
    { name: 'label', type: 'text', selector: '' },
  ];
  for (const slot of badSlots) {
    const forged = deepFreezeConfig({
      version: 1, enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [slot] } },
    });
    const res = resolveComponentOptIn(forged, 'boxhead', 'w');
    assert.equal(res.enabled, false, `forged slot must not resolve enabled: ${JSON.stringify(slot)}`);
    assert.equal(res.engaged, false);
    assert.equal(res.mode, 'off');
    assert.equal(res.reason, 'invalid-config');
    assert.equal(isOptInEnabledForGame(forged, 'boxhead'), false);
    // Parity: the authoritative validator rejects the same slot shape in raw form.
    assert.throws(() => validateOptInConfig({
      enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [slot] } },
    }));
  }
  // Positive control: a deep-frozen clone of a genuinely validated config
  // (valid slot field values) still engages through the fallback path.
  const genuine = validateOptInConfig({
    enabled: true,
    enabledGames: ['boxhead'],
    components: {
      w: {
        templateId: 't', mode: 'ir',
        slots: [{ name: 'st', type: 'state', index: 2, width: 10, fixedWidth: false, stateMap: { off: 0, on: 1 }, attrName: 'data-state' }],
      },
    },
  });
  const clone = deepFreezeConfig(JSON.parse(JSON.stringify(genuine)));
  assert.equal(resolveComponentOptIn(clone, 'boxhead', 'w').engaged, true);
});

test('M154-R3 P2-1 forged fallback parity: min/max domain, target domain, string trim semantics, map plain-object', () => {
  const badSlots = [
    // min/max must mirror assertPositiveFinite(allowZero=true).
    { name: 's', type: 'text', min: -1 },
    { name: 's', type: 'text', min: Infinity },
    { name: 's', type: 'text', min: NaN },
    { name: 's', type: 'text', min: 'a' },
    { name: 's', type: 'text', min: null },
    { name: 's', type: 'text', max: -1 },
    { name: 's', type: 'text', max: 'x' },
    // target must be 'host' | 'root' or a non-empty trimmed string.
    { name: 's', type: 'text', target: 42 },
    { name: 's', type: 'text', target: '' },
    { name: 's', type: 'text', target: ' ' },
    { name: 's', type: 'text', target: ' host' },
    { name: 's', type: 'text', target: null },
    // Trim semantics: pure-whitespace and edge-padded strings are rejected too.
    { name: ' ', type: 'text' },
    { name: ' s', type: 'text' },
    { name: 's', type: 'text', attrName: ' ' },
    { name: 's', type: 'text', attrName: ' x' },
    { name: 's', type: 'text', property: 'x ' },
    { name: 's', type: 'text', prop: ' ' },
    { name: 's', type: 'text', selector: ' x' },
  ];
  for (const slot of badSlots) {
    const forged = deepFreezeConfig({
      version: 1, enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [slot] } },
    });
    const res = resolveComponentOptIn(forged, 'boxhead', 'w');
    assert.equal(res.enabled, false, `forged slot must not resolve enabled: ${JSON.stringify(slot)}`);
    assert.equal(res.engaged, false);
    assert.equal(res.mode, 'off');
    assert.equal(res.reason, 'invalid-config');
    assert.equal(isOptInEnabledForGame(forged, 'boxhead'), false);
    assert.throws(() => validateOptInConfig({
      enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [slot] } },
    }));
  }

  // stateMap/valueMap must be plain objects (class instances are rejected even with valid values).
  class FakeMap { constructor() { this.on = 1; } }
  for (const slot of [
    { name: 's', type: 'state', stateMap: new FakeMap() },
    { name: 's', type: 'state', valueMap: new FakeMap() },
  ]) {
    const forged = deepFreezeConfig({
      version: 1, enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [slot] } },
    });
    const res = resolveComponentOptIn(forged, 'boxhead', 'w');
    assert.equal(res.enabled, false, `class-instance map must not engage: ${slot.stateMap ? 'stateMap' : 'valueMap'}`);
    assert.equal(res.reason, 'invalid-config');
    assert.throws(() => validateOptInConfig({
      enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [slot] } },
    }));
  }

  // Entry-level parity: templateId / fragmentSlotName trim semantics, knownTemplates shape.
  const badEntries = [
    { templateId: ' ' },
    { templateId: ' t' },
    { fragmentSlotName: ' ' },
    { fragmentSlotName: ' x' },
    { knownTemplates: 42 },
    { knownTemplates: 'x' },
    { knownTemplates: new FakeMap() },
  ];
  for (const extra of badEntries) {
    const entry = { templateId: 't', mode: 'ir', slots: [{ name: 's', type: 'text' }], ...extra };
    const forged = deepFreezeConfig({
      version: 1, enabled: true, enabledGames: ['boxhead'],
      components: { w: entry },
    });
    const res = resolveComponentOptIn(forged, 'boxhead', 'w');
    assert.equal(res.enabled, false, `forged entry must not resolve enabled: ${JSON.stringify(extra)}`);
    assert.equal(res.reason, 'invalid-config');
    assert.equal(isOptInEnabledForGame(forged, 'boxhead'), false);
    assert.throws(() => validateOptInConfig({
      enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [{ name: 's', type: 'text' }], ...extra } },
    }));
  }

  // Component keys must be valid identifiers (authoritative check); reserved keys stay rejected.
  for (const key of ['bad key', ' leading', '9digit']) {
    const forgedComponents = {};
    Object.defineProperty(forgedComponents, key, {
      value: { templateId: 't', mode: 'ir', slots: [{ name: 's', type: 'text' }] },
      enumerable: true,
    });
    const forged = deepFreezeConfig({ version: 1, enabled: true, enabledGames: ['boxhead'], components: forgedComponents });
    const res = resolveComponentOptIn(forged, 'boxhead', key);
    assert.equal(res.enabled, false, `invalid component key must not engage: ${JSON.stringify(key)}`);
    assert.equal(res.reason, 'invalid-config');
  }

  // Positive controls: boundary-valid forged clones still engage through the fallback path.
  const genuine = validateOptInConfig({
    enabled: true,
    enabledGames: ['boxhead'],
    components: {
      w: {
        templateId: 't', mode: 'ir',
        slots: [{ name: 'st', type: 'state', min: 0, max: 0, target: 'host', stateMap: { off: 0, on: 1 } }],
      },
      v: {
        templateId: 't', mode: 'reconcile',
        slots: [{ name: 'free', type: 'text', target: 'some.where' }],
        knownTemplates: { a: { templateId: 'x' } },
        fragmentSlotName: 'st',
      },
    },
  });
  const clone = deepFreezeConfig(JSON.parse(JSON.stringify(genuine)));
  assert.equal(resolveComponentOptIn(clone, 'boxhead', 'w').engaged, true);
  assert.equal(resolveComponentOptIn(clone, 'boxhead', 'v').engaged, true);
  // Null-prototype maps count as plain objects on both sides.
  const nullProtoMap = Object.assign(Object.create(null), { on: 1 });
  assert.doesNotThrow(() => validateOptInConfig({
    enabled: true, enabledGames: ['boxhead'],
    components: { w: { templateId: 't', mode: 'ir', slots: [{ name: 's', type: 'state', stateMap: nullProtoMap }] } },
  }));
  const forgedNullProto = deepFreezeConfig({
    version: 1, enabled: true, enabledGames: ['boxhead'],
    components: { w: { templateId: 't', mode: 'ir', slots: [{ name: 's', type: 'state', stateMap: nullProtoMap }] } },
  });
  assert.equal(resolveComponentOptIn(forgedNullProto, 'boxhead', 'w').engaged, true);
});

test('M154-R4 P2-1 forged fallback container parity: class instances, array subclasses, getter entries, knownTemplates inner freeze', () => {
  const baseRaw = () => ({
    version: 1, enabled: true, enabledGames: ['boxhead'],
    components: { w: { templateId: 't', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } },
  });

  // The-authoritative validator rejects class-instance containers in raw form
  // (assertPlainObject), so deep-frozen forged clones must fail closed too.
  class FakeRoot { constructor(o) { Object.assign(this, o); } }
  class FakeComponents { constructor(o) { Object.assign(this, o); } }
  class FakeEntry { constructor(o) { Object.assign(this, o); } }
  class FakeSlot { constructor(o) { Object.assign(this, o); } }
  class FakeBudget { constructor(o) { Object.assign(this, o); } }

  const forgedClassContainers = [];
  {
    const raw = baseRaw();
    forgedClassContainers.push(['components class instance',
      (() => { const c = baseRaw(); c.components = new FakeComponents(c.components); return c; })(),
      (() => { const r = baseRaw(); r.components = new FakeComponents(r.components); return r; })()]);
    forgedClassContainers.push(['entry class instance',
      (() => { const c = baseRaw(); c.components.w = new FakeEntry(c.components.w); return c; })(),
      (() => { const r = baseRaw(); r.components.w = new FakeEntry(r.components.w); return r; })()]);
    forgedClassContainers.push(['slot class instance',
      (() => { const c = baseRaw(); c.components.w.slots = [new FakeSlot(c.components.w.slots[0])]; return c; })(),
      (() => { const r = baseRaw(); r.components.w.slots = [new FakeSlot(r.components.w.slots[0])]; return r; })()]);
    forgedClassContainers.push(['budget class instance',
      (() => { const c = baseRaw(); c.budget = new FakeBudget({ maxL3PerWindow: 1 }); return c; })(),
      (() => { const r = baseRaw(); r.budget = new FakeBudget({ maxL3PerWindow: 1 }); return r; })()]);
    void raw;
  }
  for (const [label, forged, raw] of forgedClassContainers) {
    deepFreezeConfig(forged);
    const res = resolveComponentOptIn(forged, 'boxhead', 'w');
    assert.equal(res.enabled, false, `${label} must not resolve enabled`);
    assert.equal(res.engaged, false, `${label} must not engage`);
    assert.equal(res.reason, 'invalid-config', `${label} must fail closed`);
    assert.equal(isOptInEnabledForGame(forged, 'boxhead'), false, `${label} must not enable the game`);
    assert.throws(() => validateOptInConfig(raw), /plain object/, `${label}: authority rejects the same shape in raw form`);
  }

  // Root class instance: the authoritative path accepts the shape after
  // normalization, so the fallback must not adopt the forged instance itself.
  {
    const forged = new FakeRoot(baseRaw());
    deepFreezeConfig(forged);
    const res = resolveComponentOptIn(forged, 'boxhead', 'w');
    assert.notEqual(res.config, forged, 'root class instance must not be adopted as-is');
    if (res.engaged) {
      assert.ok(Object.isFrozen(res.config), 'snapshot must be frozen');
      assert.equal(Object.getPrototypeOf(res.config), Object.prototype);
    }
    assert.equal(isPlainShape(res.config), res.engaged);
  }

  // Array-subclass instances (enabledGames / slots) with extra own keys: the
  // authoritative path normalizes them into plain arrays; the forged instance
  // itself must never be adopted.
  class SubArr extends Array {}
  const withExtraArray = (config, mutate) => { mutate(config); return config; };
  const arrayVariants = [
    ['enabledGames subclass+extra',
      withExtraArray(baseRaw(), (c) => { const a = new SubArr('boxhead'); a.extra = 1; c.enabledGames = a; }),
      withExtraArray(baseRaw(), (c) => { const a = new SubArr('boxhead'); a.extra = 1; c.enabledGames = a; })],
    ['slots subclass+extra',
      withExtraArray(baseRaw(), (c) => { const a = new SubArr(c.components.w.slots[0]); a.extra = 1; c.components.w.slots = a; }),
      withExtraArray(baseRaw(), (c) => { const a = new SubArr(c.components.w.slots[0]); a.extra = 1; c.components.w.slots = a; })],
    ['enabledGames plain+extra key',
      withExtraArray(baseRaw(), (c) => { c.enabledGames = ['boxhead']; c.enabledGames.extra = 1; }),
      withExtraArray(baseRaw(), (c) => { c.enabledGames = ['boxhead']; c.enabledGames.extra = 1; })],
  ];
  for (const [label, forged, raw] of arrayVariants) {
    deepFreezeConfig(forged);
    const res = resolveComponentOptIn(forged, 'boxhead', 'w');
    assert.notEqual(res.config, forged, `${label}: forged array must not be adopted as-is`);
    if (res.engaged) {
      assert.ok(Object.isFrozen(res.config), `${label}: snapshot frozen`);
      assert.equal(Object.getPrototypeOf(res.config.enabledGames), Array.prototype, `${label}: enabledGames normalized to a plain array`);
      assert.equal(Object.getPrototypeOf(res.config.components.w.slots), Array.prototype, `${label}: slots normalized to a plain array`);
    }
    // The authoritative validator accepts these shapes but normalizes them;
    // pin that it never preserves the subclass/extra-key shape.
    const normalized = validateOptInConfig(raw);
    assert.equal(Object.getPrototypeOf(normalized.enabledGames), Array.prototype, `${label}: authority normalizes enabledGames`);
    assert.equal('extra' in normalized.enabledGames, false, `${label}: authority drops extra array keys`);
  }

  // Getter-bearing forged entries: the fallback must not sample a flipping
  // getter; an engaged result, if any, comes from the authoritative snapshot.
  {
    let reads = 0;
    const entry = {};
    Object.defineProperty(entry, 'templateId', { value: 't', enumerable: true });
    Object.defineProperty(entry, 'mode', {
      get() { reads += 1; return reads <= 2 ? 'ir' : 'off'; },
      enumerable: true,
    });
    Object.defineProperty(entry, 'slots', {
      value: Object.freeze([Object.freeze({ name: 'label', type: 'text' })]),
      enumerable: true,
    });
    const forged = baseRaw();
    forged.components.w = entry;
    deepFreezeConfig(forged);
    const res = resolveComponentOptIn(forged, 'boxhead', 'w');
    assert.notEqual(res.config, forged, 'getter entry must not be adopted as-is');
    assert.ok(res.engaged === false || res.config !== forged);
    void reads;
  }

  // knownTemplates inner descriptors: unfrozen or class-instance inners must
  // not be adopted forged; engagement only via the authoritative deep-frozen copy.
  const ktVariants = [
    ['dict inner unfrozen', { a: { templateId: 'x' } }, false],
    ['array inner unfrozen', [{ templateId: 'x' }], false],
    ['dict inner class instance frozen', null, true],
  ];
  for (const [label, kt, isClassInner] of ktVariants) {
    const forged = baseRaw();
    if (isClassInner) {
      class FakeKT { constructor() { this.templateId = 'x'; } }
      forged.components.w.knownTemplates = { a: new FakeKT() };
    } else {
      forged.components.w.knownTemplates = kt;
    }
    // Deep-freeze everything except leave the inner descriptor mutable when
    // the variant says unfrozen: freeze entry/kt containers only.
    if (!isClassInner) {
      Object.freeze(forged); Object.freeze(forged.enabledGames); Object.freeze(forged.components);
      const e = forged.components.w;
      Object.freeze(e.slots); Object.freeze(e.slots[0]); Object.freeze(e.knownTemplates); Object.freeze(e);
    } else {
      deepFreezeConfig(forged);
    }
    const res = resolveComponentOptIn(forged, 'boxhead', 'w');
    assert.notEqual(res.config, forged, `${label}: forged knownTemplates shape must not be adopted as-is`);
    if (res.engaged) {
      const adopted = res.config.components.w.knownTemplates;
      const inner = Array.isArray(adopted) ? adopted[0] : Object.values(adopted)[0];
      assert.ok(Object.isFrozen(inner), `${label}: snapshot inner descriptor must be frozen`);
      assert.ok(Object.isFrozen(adopted), `${label}: snapshot knownTemplates must be frozen`);
    }
    if (isClassInner) {
      const raw = baseRaw();
      class FakeKT2 { constructor() { this.templateId = 'x'; } }
      raw.components.w.knownTemplates = { a: new FakeKT2() };
      const normalized = validateOptInConfig(raw);
      // Non-plain inners pass through verbatim (only plain items get a copy),
      // then the outer knownTemplates freezes them in place.
      assert.equal(normalized.components.w.knownTemplates.a, raw.components.w.knownTemplates.a, `${label}: authority passes non-plain inners through`);
      assert.ok(Object.isFrozen(normalized.components.w.knownTemplates), `${label}: authority freezes knownTemplates`);
      assert.ok(Object.isFrozen(normalized.components.w.knownTemplates.a), `${label}: pass-through inner ends up frozen`);
      assert.equal(Object.getPrototypeOf(normalized.components.w.knownTemplates.a), FakeKT2.prototype, `${label}: inner class shape preserved by authority`);
    }
  }

  // Positive controls: genuine shapes still engage (WeakSet fast path and
  // deep-frozen JSON clones of validated configs, incl. knownTemplates).
  const genuine = validateOptInConfig(baseRaw());
  assert.equal(resolveComponentOptIn(genuine, 'boxhead', 'w').engaged, true);
  const clone = deepFreezeConfig(JSON.parse(JSON.stringify(genuine)));
  assert.equal(resolveComponentOptIn(clone, 'boxhead', 'w').engaged, true);
  // Null-prototype containers count as plain objects on both sides.
  const np = (o) => Object.assign(Object.create(null), o);
  const nullProtoForged = deepFreezeConfig(np({
    version: 1, enabled: true, enabledGames: Object.freeze(['boxhead']),
    components: np({ w: np({ templateId: 't', mode: 'ir', slots: Object.freeze([np({ name: 'label', type: 'text' })]) }) }),
  }));
  assert.equal(resolveComponentOptIn(nullProtoForged, 'boxhead', 'w').engaged, true);
  const genuineKT = validateOptInConfig({
    enabled: true, enabledGames: ['boxhead'],
    components: {
      w: { templateId: 't', mode: 'reconcile', slots: [], knownTemplates: { a: { templateId: 'x' } } },
      v: { templateId: 't', mode: 'reconcile', slots: [], knownTemplates: [{ templateId: 'x' }] },
      u: { templateId: 't', mode: 'reconcile', slots: [], knownTemplates: ['x', 42] },
    },
  });
  const ktClone = deepFreezeConfig(JSON.parse(JSON.stringify(genuineKT)));
  assert.equal(resolveComponentOptIn(ktClone, 'boxhead', 'w').engaged, true);
  assert.equal(resolveComponentOptIn(ktClone, 'boxhead', 'v').engaged, true);
  assert.equal(resolveComponentOptIn(ktClone, 'boxhead', 'u').engaged, true);
});

function isPlainShape(value) {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

test('M154-R4 P2-2 forged fallback must mirror the components.enabled reserved-key rule', () => {
  const entry = { templateId: 't', mode: 'ir', slots: [{ name: 'label', type: 'text' }] };
  const forged = deepFreezeConfig({
    version: 1, enabled: true, enabledGames: ['boxhead'],
    components: { enabled: entry, w: entry },
  });
  // Whole forged config denied through the fallback: neither key engages.
  for (const key of ['enabled', 'w']) {
    const res = resolveComponentOptIn(forged, 'boxhead', key);
    assert.equal(res.enabled, false, `components.enabled forged must deny resolve('${key}')`);
    assert.equal(res.engaged, false);
    assert.equal(res.reason, 'invalid-config');
  }
  assert.equal(isOptInEnabledForGame(forged, 'boxhead'), false);
  // Parity: the authoritative validator rejects the same raw shape.
  assert.throws(() => validateOptInConfig({
    enabled: true, enabledGames: ['boxhead'],
    components: { enabled: entry, w: entry },
  }), /enabled/);

  // The disabled shorthand normalizes to mode:'off'; that sentinel (and only
  // that sentinel) stays admissible under components.enabled.
  const genuine = validateOptInConfig({
    enabled: true, enabledGames: ['boxhead'],
    components: { enabled: false, w: entry },
  });
  assert.deepEqual(genuine.components.enabled, { templateId: '__disabled__', slots: [], mode: 'off' });
  assert.equal(resolveComponentOptIn(genuine, 'boxhead', 'w').engaged, true);
  const clone = deepFreezeConfig(JSON.parse(JSON.stringify(genuine)));
  assert.equal(resolveComponentOptIn(clone, 'boxhead', 'w').engaged, true);
  assert.equal(resolveComponentOptIn(clone, 'boxhead', 'enabled').engaged, false);
  assert.equal(resolveComponentOptIn(clone, 'boxhead', 'enabled').reason, 'component-mode-off');

  // A forged non-sentinel entry under components.enabled (here: reconcile with
  // slots) is denied even though it is otherwise well-formed.
  const forgedReconcile = deepFreezeConfig({
    version: 1, enabled: true, enabledGames: ['boxhead'],
    components: { enabled: { templateId: 't', mode: 'reconcile', slots: [{ name: 'label', type: 'text' }] } },
  });
  const resR = resolveComponentOptIn(forgedReconcile, 'boxhead', 'enabled');
  assert.equal(resR.enabled, false);
  assert.equal(resR.reason, 'invalid-config');
});

// --- M154 R5 review P2 regression -------------------------------------------
// The forged-config fallback must validate the full own-key set (Reflect.ownKeys:
// non-enumerable and Symbol keys included) and data-descriptor shapes, exactly
// like the authoritative normalized output. Object.keys-only mirrors adopted
// forged objects themselves (root/entry/enabledGames non-enumerable extras,
// entry.mode non-enumerable flipping getter) and let getter-valued
// stateMap/valueMap entries ride the write path in manager.mjs. After the fix
// these forged shapes are never adopted (config !== forged); engagement, if
// any, comes from the authoritative normalized snapshot which drops
// non-enumerable/Symbol keys and materializes maps as data properties.

test('M154-R5 P2-1/P2-2 forged fallback own-key parity: non-enumerable/Symbol keys and getter-valued stateMap must not be adopted', () => {
  const baseRaw = () => ({
    version: 1, enabled: true, enabledGames: ['boxhead'],
    components: { w: { templateId: 't', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } },
  });
  const assertNotAdopted = (label, forged) => {
    const res = resolveComponentOptIn(forged, 'boxhead', 'w');
    assert.notEqual(res.config, forged, `${label}: forged object must not be adopted as-is`);
    if (res.engaged) {
      assert.ok(isPlainShape(res.config), `${label}: snapshot root must be plain`);
      assert.ok(Object.isFrozen(res.config), `${label}: snapshot must be frozen`);
    }
    return res;
  };

  // Root non-enumerable extra key: authority ignores it in the normalized
  // snapshot, so the forged root itself must not be adopted.
  {
    const forged = baseRaw();
    Object.defineProperty(forged, 'surprise', { value: true, enumerable: false });
    deepFreezeConfig(forged);
    const res = assertNotAdopted('root non-enumerable extra key', forged);
    assert.equal(res.engaged, true, 'authority snapshot drops the non-enumerable key and engages');
    assert.equal(Reflect.ownKeys(res.config).includes('surprise'), false);
  }

  // enabledGames non-enumerable extra key on an otherwise plain array.
  {
    const forged = baseRaw();
    Object.defineProperty(forged.enabledGames, 'extra', { value: 1, enumerable: false });
    deepFreezeConfig(forged);
    const res = assertNotAdopted('enabledGames non-enumerable extra key', forged);
    assert.equal(res.engaged, true);
    assert.equal(Object.getPrototypeOf(res.config.enabledGames), Array.prototype);
    assert.equal(Reflect.ownKeys(res.config.enabledGames).includes('extra'), false);
  }

  // Entry non-enumerable extra key.
  {
    const forged = baseRaw();
    Object.defineProperty(forged.components.w, 'banana', { value: true, enumerable: false });
    deepFreezeConfig(forged);
    const res = assertNotAdopted('entry non-enumerable extra key', forged);
    assert.equal(res.engaged, true);
    assert.equal(Reflect.ownKeys(res.config.components.w).includes('banana'), false);
  }

  // Root Symbol extra key (enumerable): invisible to Object.keys mirrors.
  {
    const forged = baseRaw();
    const sym = Symbol('surprise');
    Object.defineProperty(forged, sym, { value: true, enumerable: true });
    deepFreezeConfig(forged);
    const res = assertNotAdopted('root symbol extra key', forged);
    assert.equal(res.engaged, true);
    assert.equal(Reflect.ownKeys(res.config).includes(sym), false);
  }

  // entry.mode as a non-enumerable flipping getter: the fallback must reject
  // on the accessor descriptor without adopting the forged entry; any outcome
  // comes from the authoritative snapshot, never the forged object.
  {
    let reads = 0;
    const entry = {};
    Object.defineProperty(entry, 'templateId', { value: 't', enumerable: true });
    Object.defineProperty(entry, 'mode', {
      get() { reads += 1; return reads <= 2 ? 'ir' : 'off'; },
      enumerable: false,
    });
    Object.defineProperty(entry, 'slots', {
      value: [{ name: 'label', type: 'text' }],
      enumerable: true,
    });
    const forged = baseRaw();
    forged.components.w = entry;
    deepFreezeConfig(forged);
    assertNotAdopted('entry.mode non-enumerable flipping getter', forged);
    void reads;
  }

  // stateMap with a getter value: frozen but accessor-shaped. The fallback
  // must reuse the data-descriptor helper (manager reads stateMap directly on
  // the write path); the authoritative spread materializes a data property.
  {
    const map = {};
    Object.defineProperty(map, 'on', { get() { return 1; }, enumerable: true });
    const forged = baseRaw();
    forged.components.w.slots = [{ name: 'st', type: 'state', stateMap: map }];
    deepFreezeConfig(forged);
    const res = assertNotAdopted('stateMap getter value', forged);
    assert.equal(res.engaged, true, 'authority snapshot materializes the map as data properties');
    const snapMap = res.config.components.w.slots[0].stateMap;
    const desc = Object.getOwnPropertyDescriptor(snapMap, 'on');
    assert.ok(desc && 'value' in desc, 'snapshot stateMap value must be a data property');
    assert.equal(desc.value, 1);
  }

  // stateMap with a non-enumerable out-of-domain value: invisible to
  // Object.keys mirrors; the authority spread drops it from the snapshot.
  {
    const map = { on: 1 };
    Object.defineProperty(map, 'bad', { value: -1, enumerable: false });
    const forged = baseRaw();
    forged.components.w.slots = [{ name: 'st', type: 'state', stateMap: map }];
    deepFreezeConfig(forged);
    const res = assertNotAdopted('stateMap non-enumerable bad value', forged);
    assert.equal(res.engaged, true);
    assert.equal(Reflect.ownKeys(res.config.components.w.slots[0].stateMap).includes('bad'), false);
  }

  // Positive controls unchanged: WeakSet fast path and enumerable deep-frozen
  // JSON clones (including a stateMap slot) still engage.
  const genuine = validateOptInConfig({
    enabled: true, enabledGames: ['boxhead'],
    components: {
      w: { templateId: 't', mode: 'ir', slots: [{ name: 'st', type: 'state', stateMap: { off: 0, on: 1 } }] },
    },
  });
  assert.equal(resolveComponentOptIn(genuine, 'boxhead', 'w').engaged, true);
  const clone = deepFreezeConfig(JSON.parse(JSON.stringify(genuine)));
  assert.equal(resolveComponentOptIn(clone, 'boxhead', 'w').engaged, true);
});

// --- M154 R6 review P2 regression -------------------------------------------
// knownTemplates inner plain-object items (array form and dict values) carrying
// non-enumerable or Symbol *data* keys were still adopted as-is by the forged
// fallback: isForgedKnownTemplateItem read item[key] for every own key and let
// primitive hidden values pass, while the authoritative validator's shallow
// copy ({...item} / Object.keys dict construction) drops hidden keys from the
// snapshot. Same-keyset caliber at dict-container, item, and nested-object
// levels: only enumerable string data keys may be adopted; hidden keys reject
// adoption and engagement comes from the authoritative snapshot instead.

test('M154-R6 P2 knownTemplates hidden data keys (dict container, array/dict items, nested object) must not be adopted as-is', () => {
  const baseRaw = () => ({
    version: 1, enabled: true, enabledGames: ['boxhead'],
    components: { w: { templateId: 't', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } },
  });
  const assertNotAdopted = (label, forged) => {
    const res = resolveComponentOptIn(forged, 'boxhead', 'w');
    assert.notEqual(res.config, forged, `${label}: forged object must not be adopted as-is`);
    assert.equal(res.engaged, true, `${label}: authoritative snapshot must engage`);
    return res;
  };

  // Array-form item with a non-enumerable data key.
  {
    const forged = baseRaw();
    forged.components.w.knownTemplates = [{ templateId: 'x' }];
    Object.defineProperty(forged.components.w.knownTemplates[0], 'hidden', { value: 1, enumerable: false });
    deepFreezeConfig(forged);
    const res = assertNotAdopted('array item non-enumerable data key', forged);
    const snapItem = res.config.components.w.knownTemplates[0];
    assert.equal(Reflect.ownKeys(snapItem).includes('hidden'), false, 'snapshot item drops the hidden key');
    assert.equal(snapItem.templateId, 'x');
  }

  // Array-form item with a non-enumerable Symbol data key.
  {
    const forged = baseRaw();
    const sym = Symbol('hidden');
    forged.components.w.knownTemplates = [{ templateId: 'x' }];
    Object.defineProperty(forged.components.w.knownTemplates[0], sym, { value: 1, enumerable: false });
    deepFreezeConfig(forged);
    const res = assertNotAdopted('array item Symbol data key', forged);
    assert.equal(Reflect.ownKeys(res.config.components.w.knownTemplates[0]).includes(sym), false);
  }

  // Array-form item with an enumerable Symbol data key: the validator's spread
  // re-materializes it, so only the forged identity must be rejected.
  {
    const forged = baseRaw();
    const sym = Symbol('listed');
    forged.components.w.knownTemplates = [{ templateId: 'x' }];
    Object.defineProperty(forged.components.w.knownTemplates[0], sym, { value: 1, enumerable: true });
    deepFreezeConfig(forged);
    assertNotAdopted('array item enumerable Symbol key', forged);
  }

  // Dict-form value item with a non-enumerable data key.
  {
    const forged = baseRaw();
    forged.components.w.knownTemplates = { a: { templateId: 'x' } };
    Object.defineProperty(forged.components.w.knownTemplates.a, 'hidden', { value: 1, enumerable: false });
    deepFreezeConfig(forged);
    const res = assertNotAdopted('dict value item non-enumerable data key', forged);
    assert.equal(Reflect.ownKeys(res.config.components.w.knownTemplates.a).includes('hidden'), false);
  }

  // Dict-form value item with a Symbol data key.
  {
    const forged = baseRaw();
    const sym = Symbol('hidden');
    forged.components.w.knownTemplates = { a: { templateId: 'x' } };
    Object.defineProperty(forged.components.w.knownTemplates.a, sym, { value: 1, enumerable: false });
    deepFreezeConfig(forged);
    const res = assertNotAdopted('dict value item Symbol data key', forged);
    assert.equal(Reflect.ownKeys(res.config.components.w.knownTemplates.a).includes(sym), false);
  }

  // Dict container itself carrying a hidden entry (Object.keys drops it).
  {
    const forged = baseRaw();
    forged.components.w.knownTemplates = { a: { templateId: 'x' } };
    Object.defineProperty(forged.components.w.knownTemplates, 'hiddenItem', {
      value: Object.freeze({ templateId: 'y' }), enumerable: false,
    });
    deepFreezeConfig(forged);
    const res = assertNotAdopted('dict container non-enumerable entry', forged);
    assert.deepEqual(Object.keys(res.config.components.w.knownTemplates), ['a']);
  }

  // Nested sub-object inside an item carrying a hidden data key: authority
  // keeps the sub-object by reference, but the forged root must not be adopted.
  {
    const forged = baseRaw();
    forged.components.w.knownTemplates = [{ templateId: 'x', meta: { level: 1 } }];
    Object.defineProperty(forged.components.w.knownTemplates[0].meta, 'hidden', { value: 1, enumerable: false });
    deepFreezeConfig(forged);
    const res = assertNotAdopted('nested sub-object hidden data key', forged);
    const snapItem = res.config.components.w.knownTemplates[0];
    assert.notEqual(snapItem, forged.components.w.knownTemplates[0], 'snapshot item must be the validator copy');
    assert.equal(snapItem.meta, forged.components.w.knownTemplates[0].meta, 'authority passes sub-objects through by reference');
  }

  // Positive controls unchanged: fully enumerable knownTemplates shapes engage
  // (WeakSet fast path, JSON deep-frozen clones, hand-built enumerable forged
  // clones), and the disabled path stays closed.
  const genuine = validateOptInConfig({
    enabled: true, enabledGames: ['boxhead'],
    components: {
      w: { templateId: 't', mode: 'reconcile', slots: [], knownTemplates: { a: { templateId: 'x' } } },
      v: { templateId: 't', mode: 'reconcile', slots: [], knownTemplates: [{ templateId: 'x' }, 'y', 42] },
    },
  });
  assert.equal(resolveComponentOptIn(genuine, 'boxhead', 'w').engaged, true);
  assert.equal(resolveComponentOptIn(genuine, 'boxhead', 'v').engaged, true);
  const clone = deepFreezeConfig(JSON.parse(JSON.stringify(genuine)));
  assert.equal(resolveComponentOptIn(clone, 'boxhead', 'w').engaged, true);
  assert.equal(resolveComponentOptIn(clone, 'boxhead', 'v').engaged, true);
  const enumerableForged = baseRaw();
  enumerableForged.components.w.knownTemplates = [{ templateId: 'x', html: '<div/>' }];
  deepFreezeConfig(enumerableForged);
  assert.equal(resolveComponentOptIn(enumerableForged, 'boxhead', 'w').engaged, true);
  const disabled = baseRaw();
  disabled.enabled = false;
  disabled.components.w.knownTemplates = [{ templateId: 'x' }];
  Object.defineProperty(disabled.components.w.knownTemplates[0], 'hidden', { value: 1, enumerable: false });
  deepFreezeConfig(disabled);
  const off = resolveComponentOptIn(disabled, 'boxhead', 'w');
  assert.equal(off.engaged, false, 'disabled path must stay closed');
  assert.equal(off.reason, 'opt-in-disabled');
});
