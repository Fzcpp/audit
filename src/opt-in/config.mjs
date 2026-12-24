import { SLOT_TYPES } from '../runtime/templates.mjs';

export const OPT_IN_SCHEMA_VERSION = 1;

export const KNOWN_GAME_IDS = Object.freeze([
  'boxhead',
  'metro-dash',
  'fruit-ninja',
  'brick-breaker',
  'crossy-road',
  'clash-royale',
  'flippy-knife',
  'sheep-sheep',
  'random-dice',
]);

export const OPT_IN_MODES = Object.freeze(['ir', 'reconcile', 'off']);

export const COMPONENT_KEYS = Object.freeze([
  'templateId',
  'slots',
  'mode',
  'l1Allowed',
  'fallbackEnabled',
  'knownTemplates',
  'fragmentSlotName',
]);

const SLOT_SPEC_KEYS = Object.freeze([
  'name',
  'type',
  'domKind',
  'attrName',
  'property',
  'prop',
  'selector',
  'target',
  'index',
  'fixedWidth',
  'width',
  'stateMap',
  'valueMap',
  'min',
  'max',
]);

const BUDGET_KEYS = Object.freeze([
  'maxL3PerWindow',
  'l3WindowMs',
  'windowMs',
  'pinDurationMs',
  'maxFrameMs',
  'maxWallToSettledMs',
]);

const WRITE_KINDS = Object.freeze([
  'text',
  'attr',
  'class',
  'style',
  'innerHTML',
  'scroll',
  'visibility',
  'progress',
  'state',
]);

const IDENT_RE = /^[A-Za-z_$][\w$-]*$/;

export function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    throw new TypeError('deepFreeze: typed arrays and ArrayBuffer views are not supported in opt-in configs');
  }
  for (const key of Reflect.ownKeys(value)) {
    deepFreeze(value[key], seen);
  }
  return Object.freeze(value);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertPlainObject(value, label) {
  if (!isPlainObject(value)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '' || value !== value.trim()) {
    throw new TypeError(`${label} must be a non-empty trimmed string`);
  }
  return value;
}

function assertBoolean(value, label) {
  if (typeof value !== 'boolean') {
    throw new TypeError(`${label} must be a boolean`);
  }
  return value;
}

function assertPositiveFinite(value, label, allowZero = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || (allowZero ? value < 0 : value <= 0)) {
    throw new RangeError(`${label} must be a finite number ${allowZero ? '>=' : '>'} 0`);
  }
  return value;
}

function assertAllowedKeys(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new Error(`${label} has unknown key '${key}'`);
    }
  }
}

function normalizeAllowedGames(allowedGames) {
  const list = allowedGames === undefined || allowedGames === null ? KNOWN_GAME_IDS : allowedGames;
  if (!Array.isArray(list) || list.length === 0) {
    throw new TypeError('allowedGames must be a non-empty array of game ids');
  }
  const out = new Set();
  for (let i = 0; i < list.length; i += 1) {
    assertNonEmptyString(list[i], `allowedGames[${i}]`);
    out.add(list[i]);
  }
  return out;
}

function validateSlotSpec(raw, index, labelPrefix) {
  const label = `${labelPrefix}.slots[${index}]`;
  if (typeof raw === 'string') {
    assertNonEmptyString(raw, label);
    return Object.freeze({ name: raw });
  }
  assertPlainObject(raw, label);
  assertAllowedKeys(raw, SLOT_SPEC_KEYS, label);
  assertNonEmptyString(raw.name, `${label}.name`);

  if (raw.type !== undefined) {
    if (!SLOT_TYPES.includes(raw.type)) {
      throw new Error(`${label}.type must be one of ${SLOT_TYPES.join('|')}, got '${String(raw.type)}'`);
    }
  }
  if (raw.domKind !== undefined) {
    if (!WRITE_KINDS.includes(raw.domKind)) {
      throw new Error(`${label}.domKind must be one of ${WRITE_KINDS.join('|')}, got '${String(raw.domKind)}'`);
    }
  }
  if (raw.type === 'text' && raw.domKind !== undefined && raw.domKind !== 'text') {
    throw new Error(`${label}.domKind must be 'text' for a text slot`);
  }
  if (raw.type === 'visibility' && raw.domKind !== undefined && raw.domKind !== 'visibility' && raw.domKind !== 'attr' && raw.domKind !== 'class') {
    throw new Error(`${label}.domKind '${raw.domKind}' is incompatible with visibility slot`);
  }
  if (raw.type === 'progress' && raw.domKind !== undefined && raw.domKind !== 'progress' && raw.domKind !== 'style' && raw.domKind !== 'attr') {
    throw new Error(`${label}.domKind '${raw.domKind}' is incompatible with progress slot`);
  }
  if (raw.type === 'state' && raw.domKind !== undefined && raw.domKind !== 'state' && raw.domKind !== 'class' && raw.domKind !== 'attr') {
    throw new Error(`${label}.domKind '${raw.domKind}' is incompatible with state slot`);
  }

  if (raw.attrName !== undefined) assertNonEmptyString(raw.attrName, `${label}.attrName`);
  if (raw.property !== undefined) assertNonEmptyString(raw.property, `${label}.property`);
  if (raw.prop !== undefined) assertNonEmptyString(raw.prop, `${label}.prop`);
  if (raw.selector !== undefined) assertNonEmptyString(raw.selector, `${label}.selector`);
  if (raw.target !== undefined) {
    if (raw.target !== 'host' && raw.target !== 'root') {
      assertNonEmptyString(raw.target, `${label}.target`);
    }
  }
  if (raw.domKind === 'attr' && raw.attrName === undefined && raw.property === undefined) {
    throw new Error(`${label}: domKind 'attr' requires attrName or property`);
  }
  if (raw.domKind === 'style' && raw.prop === undefined && raw.property === undefined) {
    throw new Error(`${label}: domKind 'style' requires prop or property`);
  }
  if (raw.domKind === 'innerHTML' || raw.domKind === 'scroll') {
    throw new Error(`${label}: domKind '${raw.domKind}' is not a slot kind`);
  }

  if (raw.index !== undefined && (!Number.isInteger(raw.index) || raw.index < 0)) {
    throw new RangeError(`${label}.index must be a non-negative integer`);
  }
  if (raw.fixedWidth !== undefined) assertBoolean(raw.fixedWidth, `${label}.fixedWidth`);
  if (raw.width !== undefined) assertPositiveFinite(raw.width, `${label}.width`);
  if (raw.stateMap !== undefined || raw.valueMap !== undefined) {
    const mapLabel = raw.stateMap !== undefined ? `${label}.stateMap` : `${label}.valueMap`;
    const map = raw.stateMap !== undefined ? raw.stateMap : raw.valueMap;
    assertPlainObject(map, mapLabel);
    for (const key of Object.keys(map)) {
      const val = map[key];
      const ok = typeof val === 'number' && Number.isInteger(val) && val >= 0
        || typeof val === 'string'
        || typeof val === 'boolean';
      if (!ok) throw new TypeError(`${mapLabel}.${key} must be a non-negative integer, string or boolean`);
    }
  }
  if (raw.min !== undefined) assertPositiveFinite(raw.min, `${label}.min`, true);
  if (raw.max !== undefined) assertPositiveFinite(raw.max, `${label}.max`, true);
  if (raw.min !== undefined && raw.max !== undefined && raw.max < raw.min) {
    throw new RangeError(`${label}.max must be >= min`);
  }
  if (raw.type === 'state' || raw.stateMap !== undefined || raw.valueMap !== undefined) {
    const map = raw.stateMap || raw.valueMap;
    if (map) {
      for (const key of Object.keys(map)) {
        const val = map[key];
        if (typeof val === 'number' && (!Number.isInteger(val) || val < 0 || val > 0xffffffff)) {
          throw new RangeError(`${label} stateMap values must be u32 integers`);
        }
      }
    }
  }

  const normalized = { name: raw.name };
  for (const key of SLOT_SPEC_KEYS) {
    if (key !== 'name' && raw[key] !== undefined) normalized[key] = raw[key];
  }
  return deepFreeze(normalized);
}

function validateComponentEntry(raw, label) {
  assertPlainObject(raw, label);
  assertAllowedKeys(raw, COMPONENT_KEYS, label);
  assertNonEmptyString(raw.templateId, `${label}.templateId`);
  if (!OPT_IN_MODES.includes(raw.mode)) {
    throw new Error(`${label}.mode must be one of ${OPT_IN_MODES.join('|')}, got '${String(raw.mode)}'`);
  }
  if (!Array.isArray(raw.slots)) {
    throw new TypeError(`${label}.slots must be an array`);
  }
  const slots = [];
  const seenNames = new Set();
  for (let i = 0; i < raw.slots.length; i += 1) {
    const spec = validateSlotSpec(raw.slots[i], i, label);
    if (seenNames.has(spec.name)) {
      throw new Error(`${label}.slots has duplicate slot name '${spec.name}'`);
    }
    seenNames.add(spec.name);
    slots.push(spec);
  }
  if (raw.mode === 'ir' && slots.length === 0) {
    throw new Error(`${label}.slots must not be empty when mode is 'ir'`);
  }

  if (raw.l1Allowed !== undefined) assertBoolean(raw.l1Allowed, `${label}.l1Allowed`);
  if (raw.fallbackEnabled !== undefined) assertBoolean(raw.fallbackEnabled, `${label}.fallbackEnabled`);
  if (raw.knownTemplates !== undefined) {
    if (!Array.isArray(raw.knownTemplates) && !isPlainObject(raw.knownTemplates)) {
      throw new TypeError(`${label}.knownTemplates must be an array or plain object`);
    }
  }
  if (raw.fragmentSlotName !== undefined) assertNonEmptyString(raw.fragmentSlotName, `${label}.fragmentSlotName`);

  const out = {
    templateId: raw.templateId,
    slots,
    mode: raw.mode,
  };
  if (raw.l1Allowed !== undefined) out.l1Allowed = raw.l1Allowed;
  if (raw.fallbackEnabled !== undefined) out.fallbackEnabled = raw.fallbackEnabled;
  if (raw.knownTemplates !== undefined) out.knownTemplates = raw.knownTemplates;
  if (raw.fragmentSlotName !== undefined) out.fragmentSlotName = raw.fragmentSlotName;
  return deepFreeze(out);
}

function validateBudget(raw) {
  assertPlainObject(raw, 'budget');
  assertAllowedKeys(raw, BUDGET_KEYS, 'budget');
  if (raw.maxL3PerWindow !== undefined && (!Number.isInteger(raw.maxL3PerWindow) || raw.maxL3PerWindow < 0)) {
    throw new RangeError('budget.maxL3PerWindow must be a non-negative integer');
  }
  if (raw.l3WindowMs !== undefined) assertPositiveFinite(raw.l3WindowMs, 'budget.l3WindowMs');
  if (raw.windowMs !== undefined) assertPositiveFinite(raw.windowMs, 'budget.windowMs');
  if (raw.pinDurationMs !== undefined) assertPositiveFinite(raw.pinDurationMs, 'budget.pinDurationMs');
  if (raw.maxFrameMs !== undefined) assertPositiveFinite(raw.maxFrameMs, 'budget.maxFrameMs');
  if (raw.maxWallToSettledMs !== undefined) assertPositiveFinite(raw.maxWallToSettledMs, 'budget.maxWallToSettledMs');
  return deepFreeze({ ...raw });
}

function looksLikeComponentEntry(value) {
  return isPlainObject(value) && (
    value.templateId !== undefined
    || value.mode !== undefined
    || value.slots !== undefined
  );
}

function normalizeRawShape(config, allowedGamesSet) {
  if (config === undefined) {
    return deepFreeze({
      version: OPT_IN_SCHEMA_VERSION,
      enabled: false,
      enabledGames: [],
      components: {},
    });
  }
  if (!isPlainObject(config)) {
    throw new TypeError('opt-in config must be a plain object');
  }

  let version = OPT_IN_SCHEMA_VERSION;
  if (config.version !== undefined) version = config.version;
  else if (config.schemaVersion !== undefined) version = config.schemaVersion;
  if (version !== OPT_IN_SCHEMA_VERSION) {
    throw new RangeError(`opt-in config version must be ${OPT_IN_SCHEMA_VERSION}, got ${String(version)}`);
  }

  let enabled = false;
  if (config.enabled !== undefined) enabled = assertBoolean(config.enabled, 'enabled');
  else if (config.optInEnabled !== undefined) enabled = assertBoolean(config.optInEnabled, 'optInEnabled');

  let enabledGames = [];
  if (config.enabledGames !== undefined) {
    if (!Array.isArray(config.enabledGames)) throw new TypeError('enabledGames must be an array of game ids');
    const seen = new Set();
    for (let i = 0; i < config.enabledGames.length; i += 1) {
      const gameId = assertNonEmptyString(config.enabledGames[i], `enabledGames[${i}]`);
      if (!allowedGamesSet.has(gameId)) {
        throw new Error(`enabledGames[${i}] unknown game id '${gameId}'`);
      }
      if (!seen.has(gameId)) {
        seen.add(gameId);
        enabledGames.push(gameId);
      }
    }
  } else if (config.gameId !== undefined) {
    assertNonEmptyString(config.gameId, 'gameId');
    if (!allowedGamesSet.has(config.gameId)) {
      throw new Error(`unknown game id '${config.gameId}'`);
    }
    enabledGames = [config.gameId];
  }

  let components = {};
  if (config.components !== undefined) {
    assertPlainObject(config.components, 'components');
    for (const key of Object.keys(config.components)) {
      assertNonEmptyString(key, 'componentKey');
      if (!IDENT_RE.test(key)) {
        throw new Error(`components key '${key}' is not a valid component identifier`);
      }
      const label = `components['${key}']`;
      const raw = config.components[key];
      if (key === 'enabled' && looksLikeComponentEntry(raw)) {
        throw new Error(`${label}: reserved key 'enabled' cannot be a component entry`);
      }
      if (raw === false || raw === 'off' || (isPlainObject(raw) && raw.mode === 'off' && raw.templateId === undefined && (raw.slots === undefined || raw.slots.length === 0))) {
        components[key] = deepFreeze({ templateId: '__disabled__', slots: [], mode: 'off' });
        continue;
      }
      components[key] = validateComponentEntry(raw, label);
    }
  } else if (config.templateId !== undefined || config.mode !== undefined || config.slots !== undefined) {
    const single = validateComponentEntry({
      templateId: config.templateId || 'inline-component',
      mode: config.mode !== undefined ? config.mode : 'ir',
      slots: config.slots !== undefined ? config.slots : [],
      ...(config.l1Allowed !== undefined ? { l1Allowed: config.l1Allowed } : {}),
      ...(config.fallbackEnabled !== undefined ? { fallbackEnabled: config.fallbackEnabled } : {}),
    }, 'config');
    components = { __default__: single };
  }

  const budget = config.budget !== undefined ? validateBudget(config.budget) : undefined;

  const normalized = {
    version: OPT_IN_SCHEMA_VERSION,
    enabled,
    enabledGames,
    components,
  };
  if (budget !== undefined) normalized.budget = budget;
  if (config.gameId !== undefined) normalized.gameId = config.gameId;
  return deepFreeze(normalized);
}

export function validateOptInConfig(config, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const allowedGamesSet = normalizeAllowedGames(opts.allowedGames);
  if (config !== undefined) {
    assertPlainObject(config, 'opt-in config');
    if (!looksLikeConfigRoot(config)) {
      throw new Error('opt-in config has unknown root keys or invalid structure');
    }
  }
  return normalizeRawShape(config, allowedGamesSet);
}

const ROOT_KEYS = Object.freeze([
  'version',
  'schemaVersion',
  'enabled',
  'optInEnabled',
  'enabledGames',
  'gameId',
  'components',
  'budget',
  'templateId',
  'mode',
  'slots',
  'l1Allowed',
  'fallbackEnabled',
]);

function looksLikeConfigRoot(config) {
  for (const key of Object.keys(config)) {
    if (!ROOT_KEYS.includes(key)) {
      throw new Error(`opt-in config has unknown root key '${key}' (wrap component entries under components: { ... })`);
    }
  }
  return true;
}

export function isOptInEnabledForGame(config, gameId) {
  if (typeof gameId !== 'string' || gameId.trim() === '') return false;
  const cfg = isNormalizedOptInConfig(config) ? config : validateOptInConfig(config);
  if (!cfg.enabled) return false;
  if (cfg.gameId !== undefined && cfg.gameId !== gameId) return false;
  return cfg.enabledGames.includes(gameId);
}

export function resolveComponentOptIn(config, gameId, componentKey) {
  const cfg = isNormalizedOptInConfig(config) ? config : validateOptInConfig(config);
  const offResult = (reason, component = null) => ({
    enabled: false,
    engaged: false,
    mode: 'off',
    status: 'bypassed-native',
    reason,
    componentKey: typeof componentKey === 'string' ? componentKey : '',
    gameId: typeof gameId === 'string' ? gameId : '',
    templateId: component && component.templateId ? component.templateId : null,
    slots: component ? component.slots : Object.freeze([]),
    l1Allowed: component ? component.l1Allowed !== false : true,
    fallbackEnabled: component ? component.fallbackEnabled !== false : true,
    component,
    config: cfg,
  });

  if (typeof componentKey !== 'string' || componentKey.length === 0) {
    return offResult('missing-component-key');
  }
  if (!isOptInEnabledForGame(cfg, gameId)) {
    return offResult(cfg.enabled ? 'game-not-enabled' : 'opt-in-disabled');
  }
  const component = Object.prototype.hasOwnProperty.call(cfg.components, componentKey)
    ? cfg.components[componentKey]
    : null;
  if (!component) {
    return offResult('component-not-listed');
  }
  if (component.mode === 'off') {
    return offResult('component-mode-off', component);
  }
  if (component.mode === 'reconcile') {
    return {
      enabled: true,
      engaged: true,
      mode: 'reconcile',
      status: 'engaged',
      reason: 'enabled-reconcile',
      componentKey,
      gameId,
      templateId: component.templateId,
      slots: component.slots,
      l1Allowed: component.l1Allowed !== false,
      fallbackEnabled: component.fallbackEnabled !== false,
      component,
      config: cfg,
    };
  }
  return {
    enabled: true,
    engaged: true,
    mode: 'ir',
    status: 'engaged',
    reason: 'enabled-ir',
    componentKey,
    gameId,
    templateId: component.templateId,
    slots: component.slots,
    l1Allowed: component.l1Allowed !== false,
    fallbackEnabled: component.fallbackEnabled !== false,
    component,
    config: cfg,
  };
}

function isNormalizedOptInConfig(config) {
  return Boolean(
    config
    && typeof config === 'object'
    && Object.isFrozen(config)
    && config.version === OPT_IN_SCHEMA_VERSION
    && typeof config.enabled === 'boolean'
    && Array.isArray(config.enabledGames)
    && Object.isFrozen(config.enabledGames)
    && config.components
    && typeof config.components === 'object'
    && Object.isFrozen(config.components),
  );
}

