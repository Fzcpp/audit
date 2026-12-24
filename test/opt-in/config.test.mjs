import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  OPT_IN_SCHEMA_VERSION,
  KNOWN_GAME_IDS,
  deepFreeze,
  validateOptInConfig,
  isOptInEnabledForGame,
  resolveComponentOptIn,
  createOptInManager,
} from '../../src/opt-in/index.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_OPT_IN_DIR = path.resolve(TEST_DIR, '..', '..', 'src', 'opt-in');

const SIMPLE_TEMPLATE = {
  templateId: 'test.card',
  componentShapeKey: 'shape:test-card',
  skeletonElementCount: 2,
  fields: [
    { name: 'labelWidth', type: 'f32', default: 0, byteOffset: 0 },
    { name: 'barValue', type: 'f32', default: 0, byteOffset: 4 },
    { name: 'stateValue', type: 'u32', default: 0, byteOffset: 0 },
  ],
  slots: [
    { name: 'label', type: 'text', fieldName: 'labelWidth', intrinsicWidthIsolation: true },
    { name: 'bar', type: 'progress', fieldName: 'barValue' },
    { name: 'cardState', type: 'state', fieldName: 'stateValue' },
  ],
};

function baseConfig(overrides = {}) {
  return {
    version: OPT_IN_SCHEMA_VERSION,
    enabled: true,
    enabledGames: ['clash-royale', 'boxhead'],
    components: {
      manaBar: {
        templateId: 'test.card',
        mode: 'ir',
        slots: [
          { name: 'label', type: 'text', domKind: 'text' },
          { name: 'bar', type: 'progress', domKind: 'progress' },
          { name: 'cardState', type: 'state', domKind: 'state', stateMap: { idle: 0, active: 1 } },
        ],
      },
      handCards: {
        templateId: 'test.card',
        mode: 'reconcile',
        slots: ['label'],
      },
      rawFooter: {
        templateId: 'test.card',
        mode: 'off',
        slots: [],
      },
      ...overrides,
    },
  };
}

test('KNOWN_GAME_IDS contains the exact 9 games and schema version is frozen', () => {
  assert.equal(OPT_IN_SCHEMA_VERSION, 1);
  assert.equal(KNOWN_GAME_IDS.length, 9);
  assert.deepEqual([...KNOWN_GAME_IDS].sort(), [
    'boxhead',
    'brick-breaker',
    'clash-royale',
    'crossy-road',
    'flippy-knife',
    'fruit-ninja',
    'metro-dash',
    'random-dice',
    'sheep-sheep',
  ].sort());
  assert.ok(Object.isFrozen(KNOWN_GAME_IDS));
});

test('validateOptInConfig returns deep-frozen normalized config and fills safe defaults', () => {
  const cfg = validateOptInConfig();
  assert.equal(cfg.enabled, false);
  assert.deepEqual(cfg.enabledGames, []);
  assert.deepEqual(cfg.components, {});
  assert.ok(Object.isFrozen(cfg));

  const full = validateOptInConfig(baseConfig());
  assert.equal(full.enabled, true);
  assert.deepEqual(full.enabledGames, ['clash-royale', 'boxhead']);
  assert.equal(full.components.manaBar.l1Allowed, undefined);
  assert.ok(Object.isFrozen(full));
  assert.ok(Object.isFrozen(full.components));
  assert.ok(Object.isFrozen(full.components.manaBar));
  assert.ok(Object.isFrozen(full.components.manaBar.slots));
  assert.ok(Object.isFrozen(full.components.manaBar.slots[0]));
});

test('tampering with validated config throws TypeError in strict mode (deepFreeze) and does not flip switches', () => {
  const cfg = validateOptInConfig(baseConfig());
  assert.throws(() => { cfg.enabled = false; }, TypeError);
  assert.throws(() => { cfg.components.manaBar.mode = 'off'; }, TypeError);
  assert.throws(() => { cfg.components.manaBar.slots.push({ name: 'evil' }); }, TypeError);
  assert.throws(() => { cfg.components.manaBar.slots[0].name = 'wrong'; }, TypeError);
  assert.throws(() => { delete cfg.components.manaBar; }, TypeError);
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.components.manaBar.mode, 'ir');

  const plainObj = { a: { b: [{ c: 1 }] } };
  const frozen = deepFreeze(plainObj);
  assert.throws(() => { frozen.a.b[0].c = 99; }, TypeError);
  assert.equal(frozen.a.b[0].c, 1);
});

test('unknown game IDs, unknown modes, invalid slot configs and unknown keys are rejected', () => {
  assert.throws(() => validateOptInConfig(baseConfig({ bad: { templateId: 'x', mode: 'l1', slots: ['a'] } })), /mode/);
  assert.throws(() => validateOptInConfig({ ...baseConfig(), enabledGames: ['unknown-game'] }), /unknown game id/);
  assert.throws(() => validateOptInConfig({ ...baseConfig(), enabledGames: 'clash-royale' }), /array/);
  assert.throws(() => validateOptInConfig({ ...baseConfig(), version: 99 }), /version/);
  assert.throws(() => validateOptInConfig({ ...baseConfig(), surprise: true }), /unknown root key/);

  assert.throws(() => validateOptInConfig(baseConfig({ c1: { templateId: 'x', mode: 'ir', slots: [{ name: 's', type: 'banana' }] } })), /type/);
  assert.throws(() => validateOptInConfig(baseConfig({ c2: { templateId: 'x', mode: 'ir', slots: [] } })), /slots/);
  assert.throws(() => validateOptInConfig(baseConfig({ c3: { templateId: 'x', mode: 'ir', slots: ['a', 'a'] } })), /duplicate/);
  assert.throws(() => validateOptInConfig(baseConfig({ c4: { templateId: 'x', mode: 'ir', slots: [{ name: 's', domKind: 'innerHTML' }] } })), /domKind/);
  assert.throws(() => validateOptInConfig(baseConfig({ c5: { templateId: 'x', mode: 'ir', slots: [{ name: 's', domKind: 'attr' }] } })), /attrName/);
  assert.throws(() => validateOptInConfig(baseConfig({ c6: { templateId: 'x', mode: 'ir', slots: ['s'], extraKey: 1 } })), /unknown key/);

  const customGames = validateOptInConfig(
    { enabled: true, enabledGames: ['my-mod-game'], components: {} },
    { allowedGames: [...KNOWN_GAME_IDS, 'my-mod-game'] },
  );
  assert.equal(isOptInEnabledForGame(customGames, 'my-mod-game'), true);
  assert.throws(
    () => validateOptInConfig({ enabled: true, enabledGames: ['other-unlisted-game'], components: {} }, { allowedGames: ['my-mod-game'] }),
    /unknown game id/,
  );
});

test('isOptInEnabledForGame and resolveComponentOptIn enforce safe defaults strictly', () => {
  const cfg = validateOptInConfig(baseConfig());
  assert.equal(isOptInEnabledForGame(cfg, 'clash-royale'), true);
  assert.equal(isOptInEnabledForGame(cfg, 'fruit-ninja'), false);

  const enabledComp = resolveComponentOptIn(cfg, 'clash-royale', 'manaBar');
  assert.equal(enabledComp.enabled, true);
  assert.equal(enabledComp.engaged, true);
  assert.equal(enabledComp.mode, 'ir');
  assert.equal(enabledComp.status, 'engaged');

  const reconcileComp = resolveComponentOptIn(cfg, 'clash-royale', 'handCards');
  assert.equal(reconcileComp.enabled, true);
  assert.equal(reconcileComp.mode, 'reconcile');

  for (const [gameId, key, reason] of [
    ['fruit-ninja', 'manaBar', 'game-not-enabled'],
    ['clash-royale', 'unlistedWidget', 'component-not-listed'],
    ['clash-royale', 'rawFooter', 'component-mode-off'],
  ]) {
    const res = resolveComponentOptIn(cfg, gameId, key);
    assert.equal(res.enabled, false, `${gameId}/${key} must be disabled`);
    assert.equal(res.mode, 'off');
    assert.equal(res.reason, reason);
  }

  const masterOff = validateOptInConfig({ ...baseConfig(), enabled: false });
  assert.equal(isOptInEnabledForGame(masterOff, 'clash-royale'), false);
  assert.equal(resolveComponentOptIn(masterOff, 'clash-royale', 'manaBar').mode, 'off');
});

test('safe-default engagement: default disabled or unlisted components bypass 100% with zero runtime mounts', () => {
  const realRuntime = createRuntime({ templates: [SIMPLE_TEMPLATE], advanceProvider: () => 12 });
  let mountCalls = 0;
  const originalMount = realRuntime.mountInstance;
  realRuntime.mountInstance = (templateId, values) => {
    mountCalls += 1;
    return originalMount(templateId, values);
  };

  const nativeWrites = [];
  const adapter = { writeNative: (host, write) => nativeWrites.push({ host, write }) };

  // 1) Default config (nothing enabled) — 0 mount calls, engagedCount=0.
  const defaultManager = createOptInManager({ runtime: realRuntime, adapter });
  for (const gameId of KNOWN_GAME_IDS) {
    const reg = defaultManager.registerComponent({
      gameId,
      componentKey: `widget-${gameId}`,
      host: { id: gameId },
      templateDescriptor: SIMPLE_TEMPLATE,
      handle: { marker: 'provided' },
    });
    assert.equal(reg.engaged, false);
    assert.equal(reg.mode, 'off');
    assert.equal(reg.status, 'bypassed-native');
  }
  assert.equal(defaultManager.engagedCount, 0);
  assert.equal(defaultManager.bypassedCount, 9);
  assert.equal(mountCalls, 0, '0 runtime mount calls when default disabled');

  defaultManager.applyDomWrite('widget-boxhead', { kind: 'text', slotName: 'label', text: 'HP 100' });
  defaultManager.applyDomWrite('widget-clash-royale', { kind: 'class', className: 'active' });
  assert.equal(nativeWrites.length, 2);
  assert.equal(defaultManager.getStats().irApplyCalls, 0);

  // 2) Master switch ON but game not whitelisted, or component unlisted, or mode off, or template missing.
  const partialConfig = validateOptInConfig({
    enabled: true,
    enabledGames: ['clash-royale', 'boxhead'],
    components: {
      listed: { templateId: 'test.card', mode: 'ir', slots: [{ name: 'label', type: 'text' }] },
      explicitOff: { templateId: 'test.card', mode: 'off', slots: [] },
    },
  });
  const partialManager = createOptInManager({ runtime: realRuntime, adapter, config: partialConfig });

  assert.equal(partialManager.registerComponent({
    gameId: 'fruit-ninja', componentKey: 'gameOff', host: {}, templateDescriptor: SIMPLE_TEMPLATE,
  }).engaged, false);
  assert.equal(partialManager.registerComponent({
    gameId: 'clash-royale', componentKey: 'unlisted', host: {}, templateDescriptor: SIMPLE_TEMPLATE,
  }).engaged, false);
  assert.equal(partialManager.registerComponent({
    gameId: 'clash-royale', componentKey: 'explicitOff', host: {}, templateDescriptor: SIMPLE_TEMPLATE,
  }).engaged, false);
  assert.equal(partialManager.registerComponent({
    gameId: 'clash-royale', componentKey: 'noTemplate', host: {},
  }).engaged, false);
  assert.equal(partialManager.registerComponent({
    gameId: 'clash-royale', componentKey: 'listed', host: { id: 'real' }, templateDescriptor: SIMPLE_TEMPLATE,
  }).engaged, true);

  assert.equal(partialManager.engagedCount, 1, 'engagement count reflects real IR mounts, not master flag');
  assert.equal(partialManager.bypassedCount, 4);
  assert.equal(mountCalls, 1, 'exactly 1 real runtime mount happened');

  // Fake-noop / fake-switch check: claiming engagedCount>0 when everything actually bypassed is rejected by counters.
  const fakeManager = createOptInManager({ runtime: realRuntime, adapter, config: { enabled: true } });
  fakeManager.registerComponent({ gameId: 'clash-royale', componentKey: 'fake', host: {}, templateDescriptor: SIMPLE_TEMPLATE });
  assert.equal(fakeManager.engagedCount, 0, 'master enabled=true without enabledGames/components never fakes engagement');
  assert.equal(fakeManager.getStats().engagedMountsTotal, 0);
});

test('allowedGames option on manager gates registration validation', () => {
  const cfg = { enabled: true, enabledGames: ['custom-game'], components: { w: { templateId: 'test.card', mode: 'ir', slots: ['label'] } } };
  assert.throws(() => createOptInManager({ config: cfg }), /unknown game id/);
  const manager = createOptInManager({ config: cfg, allowedGames: ['custom-game'], adapter: { writeNative: () => {} } });
  assert.equal(manager.registerComponent({ gameId: 'custom-game', componentKey: 'w', host: {}, templateDescriptor: SIMPLE_TEMPLATE }).engaged, true);
  assert.equal(manager.engagedCount, 1);
});

test('src/opt-in sources are browser-safe: pure LF, zero node: imports, no TextEncoder/TextDecoder, no eval/new Function', () => {
  const files = readdirSync(SRC_OPT_IN_DIR).filter((name) => name.endsWith('.mjs')).sort();
  assert.ok(files.length >= 4, 'config, manager, trace, index modules exist');
  for (const name of files) {
    const buf = readFileSync(path.join(SRC_OPT_IN_DIR, name));
    const raw = buf.toString('utf8');
    assert.equal(raw.includes('\r'), false, `${name} must use LF line endings only`);
    assert.equal(/(?:from|import)\s*['"]node:/.test(raw), false, `${name} must not import node: modules`);
    assert.equal(/\brequire\s*\(/.test(raw), false, `${name} must not use require`);
    assert.equal(/TextEncoder|TextDecoder/.test(raw), false, `${name} must not reference TextEncoder/TextDecoder`);
    assert.equal(/(?:^|[^\w$])eval\s*\(/m.test(raw), false, `${name} must not use eval(`);
    assert.equal(/new\s+Function\b/.test(raw), false, `${name} must not use new Function`);
    assert.equal(/\bwindow\s*\[|\bwindow\s*\./.test(raw) || /\bdocument\s*\./.test(raw) || /\bglobalThis\.(window|document)\b/.test(raw), false, `${name} must not reference window/document DOM globals`);
  }
});
