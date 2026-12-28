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
// ENGINE_SLOT_TYPES is the slot-type surface the opt-in manager can actually route.
// The runtime vocabulary (SLOT_TYPES) also lists 'image', but manager has no image
// updater (buildDefaultSlotMapping returns null -> L3), so admitting 'image' would
// silently engage a component whose slots can never apply. Reject it at validation.
const ENGINE_SLOT_TYPES = Object.freeze(['text', 'progress', 'state', 'visibility']);
const RESERVED_COMPONENT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// Errors this module throws itself carry this marker (and are never exposed
// to callers), so validateOptInConfig can rethrow its own domain errors
// verbatim while converting every foreign error object into the generic
// 'opt-in config read failed' TypeError. A caller could in principle forge
// the marker on its own error object; that needs no exotic case — a thrown
// lookalike then simply propagates with its own message, which is exactly
// what an uncaught getter throw would do anyway. No security claim: this
// only keeps foreign getter/proxy errors from passing as API errors.
const VALIDATION_ERROR = Symbol('opt-in-validation-error');

function validationError(kind, message) {
  const err = kind === 'range' ? new RangeError(message)
    : kind === 'type' ? new TypeError(message)
      : new Error(message);
  Object.defineProperty(err, VALIDATION_ERROR, { value: true });
  return err;
}
// Provenance for configs actually produced by validateOptInConfig in this module instance.
// A hand-forged deep-frozen lookalike with the same shape is NOT in this set and is
// re-validated, so it cannot bypass the game whitelist or slot-type checks.
const VALIDATED_CONFIGS = new WeakSet();

export function deepFreeze(value, seen = new WeakSet()) {
  if (!(seen instanceof WeakSet)) {
    throw new TypeError('deepFreeze: seen must be a WeakSet');
  }
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    throw new TypeError('deepFreeze: typed arrays and ArrayBuffer views are not supported in opt-in configs');
  }
  const target = unwrapProxyTarget(value);
  const effective = target === null ? value : target;
  for (const key of Reflect.ownKeys(effective)) {
    const desc = Object.getOwnPropertyDescriptor(effective, key);
    if (desc && 'value' in desc) deepFreeze(desc.value, seen);
  }
  return Object.freeze(effective);
}

const PROXY_TARGET = new WeakMap();

function unwrapProxyTarget(value) {
  if (value === null || typeof value !== 'object') return null;
  if (!PROXY_TARGET.has(value)) return null;
  return PROXY_TARGET.get(value);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertPlainObject(value, label) {
  if (!isPlainObject(value)) {
    throw validationError('type', `${label} must be a plain object`);
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '' || value !== value.trim()) {
    throw validationError('type', `${label} must be a non-empty trimmed string`);
  }
  return value;
}

function assertBoolean(value, label) {
  if (typeof value !== 'boolean') {
    throw validationError('type', `${label} must be a boolean`);
  }
  return value;
}

function assertPositiveFinite(value, label, allowZero = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || (allowZero ? value < 0 : value <= 0)) {
    throw validationError('range', `${label} must be a finite number ${allowZero ? '>=' : '>'} 0`);
  }
  return value === 0 ? 0 : value;
}

function describeValueForError(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Object.is(value, -0)) return '-0';
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'symbol') return value.toString();
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  return typeof value;
}

function assertU32Integer(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw validationError('range', `${label} must be a u32 integer`);
  }
  return value === 0 ? 0 : value;
}

function assertArrayIndex(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw validationError('range', `${label} must be a non-negative integer <= ${0xffffffff}`);
  }
  return value === 0 ? 0 : value;
}

function normalizeZero(value) {
  return typeof value === 'number' && value === 0 ? 0 : value;
}

function wrapValue(value, identity) {
  if (value === null || typeof value !== 'object') return value;
  let wrappable;
  try {
    // isPlainObject samples the prototype, which a hostile Proxy can make
    // throw. Fail closed: never let a foreign trap error escape raw.
    wrappable = Array.isArray(value) || isPlainObject(value);
  } catch {
    throw validationError('type', 'opt-in config read failed');
  }
  if (!wrappable) return value;
  const seen = identity || new WeakMap();
  if (seen.has(value)) return seen.get(value);
  const cache = new Map();
  let proxy;
  proxy = new Proxy(value, {
    get(target, key) {
      const desc = Object.getOwnPropertyDescriptor(target, key);
      if (cache.has(key)) return cache.get(key);
      let inner;
      try {
        inner = Reflect.get(target, key, target);
      } catch {
        throw validationError('type', `opt-in config read failed for key '${String(key)}'`);
      }
      // A non-configurable accessor may return any value, so return the
      // wrapped memo like every other path: the get trap samples the getter
      // once and the whole tree sees that one value. A non-configurable,
      // non-writable data property must return its exact value, so the
      // original object is served (and memoized) un-wrapped there.
      if (desc && !desc.configurable && 'value' in desc && !desc.writable) {
        cache.set(key, inner);
        return inner;
      }
      const wrapped = wrapValue(inner, seen);
      cache.set(key, wrapped);
      return wrapped;
    },
  });
  seen.set(value, proxy);
  PROXY_TARGET.set(proxy, value);
  return proxy;
}

function throwLabelledTypeError(cause) {
  const err = new TypeError('opt-in config read failed');
  err.cause = cause;
  throw err;
}

function isValidationError(err) {
  // Only errors this module minted (and tagged) pass through verbatim.
  // Foreign errors — including TypeErrors from getters or proxy traps —
  // are converted to the generic read-failed TypeError by the caller.
  try {
    return err !== null && err !== undefined && err[VALIDATION_ERROR] === true;
  } catch {
    return false;
  }
}

function assertAllowedKeys(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw validationError('error', `${label} has unknown key '${key}'`);
    }
  }
}

function assertMapU32Values(map, mapLabel) {
  for (const key of Object.keys(map)) {
    const val = map[key];
    if (typeof val === 'number') assertU32Integer(val, `${mapLabel}.${key}`);
  }
}

function normalizeAllowedGames(allowedGames) {
  const list = allowedGames === undefined || allowedGames === null ? KNOWN_GAME_IDS : allowedGames;
  if (!Array.isArray(list) || list.length === 0) {
    throw validationError('type', 'allowedGames must be a non-empty array of game ids');
  }
  const out = new Set();
  for (let i = 0; i < list.length; i += 1) {
    // Sample each element once: a flipping element getter must not smuggle
    // a different id into the set than the one that was validated.
    const gameId = assertNonEmptyString(list[i], `allowedGames[${i}]`);
    out.add(gameId);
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
    if (!ENGINE_SLOT_TYPES.includes(raw.type)) {
      throw validationError('error', `${label}.type must be one of ${ENGINE_SLOT_TYPES.join('|')}, got '${describeValueForError(raw.type)}'`);
    }
  }
  if (raw.domKind !== undefined) {
    if (!WRITE_KINDS.includes(raw.domKind)) {
      throw validationError('error', `${label}.domKind must be one of ${WRITE_KINDS.join('|')}, got '${describeValueForError(raw.domKind)}'`);
    }
  }
  if (raw.type === 'text' && raw.domKind !== undefined && raw.domKind !== 'text') {
    throw validationError('error', `${label}.domKind must be 'text' for a text slot`);
  }
  if (raw.type === 'visibility' && raw.domKind !== undefined && raw.domKind !== 'visibility' && raw.domKind !== 'attr' && raw.domKind !== 'class') {
    throw validationError('error', `${label}.domKind '${raw.domKind}' is incompatible with visibility slot`);
  }
  if (raw.type === 'progress' && raw.domKind !== undefined && raw.domKind !== 'progress' && raw.domKind !== 'style' && raw.domKind !== 'attr') {
    throw validationError('error', `${label}.domKind '${raw.domKind}' is incompatible with progress slot`);
  }
  if (raw.type === 'state' && raw.domKind !== undefined && raw.domKind !== 'state' && raw.domKind !== 'class' && raw.domKind !== 'attr') {
    throw validationError('error', `${label}.domKind '${raw.domKind}' is incompatible with state slot`);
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
    throw validationError('error', `${label}: domKind 'attr' requires attrName or property`);
  }
  if (raw.domKind === 'style' && raw.prop === undefined && raw.property === undefined) {
    throw validationError('error', `${label}: domKind 'style' requires prop or property`);
  }
  if (raw.domKind === 'innerHTML' || raw.domKind === 'scroll') {
    throw validationError('error', `${label}: domKind '${raw.domKind}' is not a slot kind`);
  }

  const slotIndex = raw.index === undefined ? undefined : assertArrayIndex(raw.index, `${label}.index`);
  if (raw.fixedWidth !== undefined) assertBoolean(raw.fixedWidth, `${label}.fixedWidth`);
  if (raw.width !== undefined) assertPositiveFinite(raw.width, `${label}.width`);
  // Both maps get the full check when present: plain object, scalar values
  // (non-negative integer / string / boolean), and the u32 bound. The
  // normalized-copy loop below re-reads each map through the memoizing
  // wrapper, so the values it copies are the values validated here.
  for (const mapKey of ['stateMap', 'valueMap']) {
    if (raw[mapKey] === undefined) continue;
    const mapLabel = `${label}.${mapKey}`;
    const map = raw[mapKey];
    assertPlainObject(map, mapLabel);
    for (const key of Object.keys(map)) {
      const val = map[key];
      const ok = typeof val === 'number' && Number.isInteger(val) && val >= 0
        || typeof val === 'string'
        || typeof val === 'boolean';
      if (!ok) throw validationError('type', `${mapLabel}.${key} must be a non-negative integer, string or boolean`);
      if (typeof val === 'number') assertU32Integer(val, `${mapLabel}.${key}`);
    }
  }
  const minValue = raw.min === undefined ? undefined : assertPositiveFinite(raw.min, `${label}.min`, true);
  const maxValue = raw.max === undefined ? undefined : assertPositiveFinite(raw.max, `${label}.max`, true);
  if (minValue !== undefined && maxValue !== undefined && maxValue < minValue) {
    throw validationError('range', `${label}.max must be >= min`);
  }

  const normalized = { name: raw.name };
  for (const key of SLOT_SPEC_KEYS) {
    if (key === 'name' || raw[key] === undefined) continue;
    if (key === 'stateMap' || key === 'valueMap') {
      const copied = {};
      for (const mapKey of Object.keys(raw[key])) {
        const desc = Object.getOwnPropertyDescriptor(raw[key], mapKey);
        if (desc && 'value' in desc) copied[mapKey] = normalizeZero(desc.value);
        else if (desc && typeof desc.get === 'function') {
          copied[mapKey] = normalizeZero(raw[key][mapKey]);
        }
      }
      normalized[key] = copied;
    } else if (key === 'index') {
      normalized[key] = slotIndex;
    } else if (key === 'min') {
      normalized[key] = minValue;
    } else if (key === 'max') {
      normalized[key] = maxValue;
    } else {
      normalized[key] = normalizeZero(raw[key]);
    }
  }
  return deepFreeze(normalized);
}

function validateComponentEntry(raw, label) {
  assertPlainObject(raw, label);
  assertAllowedKeys(raw, COMPONENT_KEYS, label);
  assertNonEmptyString(raw.templateId, `${label}.templateId`);
  if (!OPT_IN_MODES.includes(raw.mode)) {
    throw validationError('error', `${label}.mode must be one of ${OPT_IN_MODES.join('|')}, got '${describeValueForError(raw.mode)}'`);
  }
  if (!Array.isArray(raw.slots)) {
    throw validationError('type', `${label}.slots must be an array`);
  }
  const slots = [];
  const seenNames = new Set();
  for (let i = 0; i < raw.slots.length; i += 1) {
    const spec = validateSlotSpec(raw.slots[i], i, label);
    if (seenNames.has(spec.name)) {
      throw validationError('error', `${label}.slots has duplicate slot name '${spec.name}'`);
    }
    seenNames.add(spec.name);
    slots.push(spec);
  }
  if (raw.mode === 'ir' && slots.length === 0) {
    throw validationError('error', `${label}.slots must not be empty when mode is 'ir'`);
  }

  if (raw.l1Allowed !== undefined) assertBoolean(raw.l1Allowed, `${label}.l1Allowed`);
  if (raw.fallbackEnabled !== undefined) assertBoolean(raw.fallbackEnabled, `${label}.fallbackEnabled`);
  if (raw.knownTemplates !== undefined) {
    if (!Array.isArray(raw.knownTemplates) && !isPlainObject(raw.knownTemplates)) {
      throw validationError('type', `${label}.knownTemplates must be an array or plain object`);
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
  if (raw.knownTemplates !== undefined) {
    // Deep-copy caller-owned template descriptors so validation never freezes them.
    // Only the top item level is shallow-copied (authority behavior pinned by
    // existing tests: nested sub-objects pass through by reference). A
    // self-cycle at that copied level is broken by dropping the back-edge,
    // so the snapshot never freezes the caller's cyclic item in place.
    const copyKnownItem = (item) => {
      if (!isPlainObject(item)) return item;
      const original = unwrapProxyTarget(item) ?? item;
      const copy = {};
      for (const key of Object.keys(item)) {
        const desc = Object.getOwnPropertyDescriptor(item, key);
        if (desc && 'value' in desc) {
          if (desc.value !== item && desc.value !== original) copy[key] = desc.value;
        } else if (desc && typeof desc.get === 'function') {
          const v = item[key];
          if (v !== item && v !== original) copy[key] = v;
        }
      }
      return copy;
    };
    out.knownTemplates = Array.isArray(raw.knownTemplates)
      ? raw.knownTemplates.map((item) => copyKnownItem(item))
      : Object.fromEntries(
        Object.keys(raw.knownTemplates).map((key) => [
          key,
          copyKnownItem(raw.knownTemplates[key]),
        ]),
      );
  }
  if (raw.fragmentSlotName !== undefined) out.fragmentSlotName = raw.fragmentSlotName;
  return deepFreeze(out);
}

function validateBudget(raw) {
  assertPlainObject(raw, 'budget');
  assertAllowedKeys(raw, BUDGET_KEYS, 'budget');
  const out = {};
  if (raw.maxL3PerWindow !== undefined) out.maxL3PerWindow = assertU32Integer(raw.maxL3PerWindow, 'budget.maxL3PerWindow');
  if (raw.l3WindowMs !== undefined) out.l3WindowMs = assertPositiveFinite(raw.l3WindowMs, 'budget.l3WindowMs');
  if (raw.windowMs !== undefined) out.windowMs = assertPositiveFinite(raw.windowMs, 'budget.windowMs');
  if (raw.pinDurationMs !== undefined) out.pinDurationMs = assertPositiveFinite(raw.pinDurationMs, 'budget.pinDurationMs');
  if (raw.maxFrameMs !== undefined) out.maxFrameMs = assertPositiveFinite(raw.maxFrameMs, 'budget.maxFrameMs');
  if (raw.maxWallToSettledMs !== undefined) out.maxWallToSettledMs = assertPositiveFinite(raw.maxWallToSettledMs, 'budget.maxWallToSettledMs');
  return deepFreeze(out);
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
    throw validationError('type', 'opt-in config must be a plain object');
  }

  if (config.version !== undefined && config.schemaVersion !== undefined && config.version !== config.schemaVersion) {
    throw validationError('error', `opt-in config version '${describeValueForError(config.version)}' disagrees with schemaVersion '${describeValueForError(config.schemaVersion)}'`);
  }
  let version = OPT_IN_SCHEMA_VERSION;
  if (config.version !== undefined) version = config.version;
  else if (config.schemaVersion !== undefined) version = config.schemaVersion;
  if (version !== OPT_IN_SCHEMA_VERSION) {
    throw validationError('range', `opt-in config version must be ${OPT_IN_SCHEMA_VERSION}, got ${describeValueForError(version)}`);
  }

  if (config.enabled !== undefined) assertBoolean(config.enabled, 'enabled');
  if (config.optInEnabled !== undefined) assertBoolean(config.optInEnabled, 'optInEnabled');
  if (config.enabled !== undefined && config.optInEnabled !== undefined && config.enabled !== config.optInEnabled) {
    throw validationError('error', `opt-in config enabled '${describeValueForError(config.enabled)}' disagrees with optInEnabled '${describeValueForError(config.optInEnabled)}'`);
  }
  let enabled = false;
  if (config.enabled !== undefined) enabled = config.enabled;
  else if (config.optInEnabled !== undefined) enabled = config.optInEnabled;

  if (config.gameId !== undefined) {
    assertNonEmptyString(config.gameId, 'gameId');
    if (!allowedGamesSet.has(config.gameId)) {
      throw validationError('error', `unknown game id '${config.gameId}'`);
    }
  }

  let enabledGames = [];
  if (config.enabledGames !== undefined) {
    if (!Array.isArray(config.enabledGames)) throw validationError('type', 'enabledGames must be an array of game ids');
    const seen = new Set();
    for (let i = 0; i < config.enabledGames.length; i += 1) {
      const gameId = assertNonEmptyString(config.enabledGames[i], `enabledGames[${i}]`);
      if (!allowedGamesSet.has(gameId)) {
        throw validationError('error', `enabledGames[${i}] unknown game id '${gameId}'`);
      }
      if (!seen.has(gameId)) {
        seen.add(gameId);
        enabledGames.push(gameId);
      }
    }
  } else if (config.gameId !== undefined) {
    assertNonEmptyString(config.gameId, 'gameId');
    if (!allowedGamesSet.has(config.gameId)) {
      throw validationError('error', `unknown game id '${config.gameId}'`);
    }
    enabledGames = [config.gameId];
  }

  let components = {};
  if (config.components !== undefined) {
    assertPlainObject(config.components, 'components');
    for (const key of Object.keys(config.components)) {
      assertNonEmptyString(key, 'componentKey');
      if (RESERVED_COMPONENT_KEYS.has(key)) {
        throw validationError('error', `components key '${key}' is reserved and cannot be a component entry`);
      }
      if (!IDENT_RE.test(key)) {
        throw validationError('error', `components key '${key}' is not a valid component identifier`);
      }
      const label = `components['${key}']`;
      const raw = config.components[key];
      if (key === 'enabled' && looksLikeComponentEntry(raw)) {
        throw validationError('error', `${label}: reserved key 'enabled' cannot be a component entry`);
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
  const frozen = deepFreeze(normalized);
  VALIDATED_CONFIGS.add(frozen);
  return frozen;
}

const OPTIONS_KEYS = Object.freeze(['allowedGames']);

function assertOptionsKeys(options, fnName) {
  if (!isPlainObject(options)) {
    throw validationError('type', `${fnName}: options must be a plain object`);
  }
  for (const key of Object.keys(options)) {
    if (!OPTIONS_KEYS.includes(key)) {
      throw validationError('type', `${fnName}: options has unknown key '${key}'`);
    }
  }
}

export function validateOptInConfig(config, options = {}) {
  // Options and the config root are wrapped before any raw sampling, so
  // throwing getters and proxy traps on either surface surface as the
  // generic read-failed TypeError instead of leaking a foreign error.
  // Errors this module minted (tagged) pass through verbatim.
  let opts;
  let allowedGamesSet;
  let wrapped;
  try {
    opts = wrapValue(options);
    assertOptionsKeys(opts, 'validateOptInConfig');
    allowedGamesSet = normalizeAllowedGames(opts.allowedGames);
    wrapped = config === undefined ? undefined : wrapValue(config);
    if (wrapped !== undefined) {
      assertPlainObject(wrapped, 'opt-in config');
      looksLikeConfigRoot(wrapped);
    }
  } catch (err) {
    if (isValidationError(err)) throw err;
    throwLabelledTypeError(err);
  }
  try {
    return normalizeRawShape(wrapped, allowedGamesSet);
  } catch (err) {
    if (isValidationError(err)) throw err;
    throwLabelledTypeError(err);
  }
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
      throw validationError('error', `opt-in config has unknown root key '${key}' (wrap component entries under components: { ... })`);
    }
  }
  return true;
}

export function isOptInEnabledForGame(config, gameId, options) {
  if (typeof gameId !== 'string' || gameId.trim() === '') return false;
  let cfg;
  let allowedSet;
  try {
    const opts = options === undefined ? {} : options;
    assertOptionsKeys(opts, 'isOptInEnabledForGame');
    allowedSet = normalizeAllowedGames(opts.allowedGames);
    cfg = isNormalizedOptInConfig(config, allowedSet) ? config : validateOptInConfig(config, opts);
  } catch {
    return false;
  }
  if (!cfg.enabled) return false;
  if (!VALIDATED_CONFIGS.has(cfg) && !allowedSet.has(gameId)) return false;
  if (cfg.gameId !== undefined && cfg.gameId !== gameId) return false;
  return cfg.enabledGames.includes(gameId);
}

export function resolveComponentOptIn(config, gameId, componentKey, options) {
  let cfg;
  try {
    const opts = options === undefined ? {} : options;
    assertOptionsKeys(opts, 'resolveComponentOptIn');
    const allowedSet = normalizeAllowedGames(opts.allowedGames);
    cfg = isNormalizedOptInConfig(config, allowedSet) ? config : validateOptInConfig(config, opts);
  } catch {
    const offForged = {
      enabled: false, engaged: false, mode: 'off', status: 'bypassed-native', reason: 'invalid-config',
      componentKey: typeof componentKey === 'string' ? componentKey : '',
      gameId: typeof gameId === 'string' ? gameId : '',
      templateId: null, slots: Object.freeze([]), l1Allowed: true, fallbackEnabled: true,
      component: null, config: null,
    };
    return offForged;
  }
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
  if (!isOptInEnabledForGame(cfg, gameId, options)) {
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

const NORMALIZED_ROOT_KEYS = Object.freeze(['version', 'enabled', 'enabledGames', 'components', 'budget', 'gameId']);

function isPlainFrozenObject(value) {
  if (!isPlainObject(value) || !Object.isFrozen(value)) return false;
  // A validated config only carries data properties (deepFreeze preserves
  // shapes, never getters); an accessor property is a forged shape the
  // fallback must not sample value-by-value. Reflect.ownKeys covers
  // non-enumerable and Symbol keys too: an enumerable-only mirror adopted
  // forged objects carrying hidden extras (M154-R5).
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !('value' in desc)) return false;
  }
  return true;
}

// Mirrors the authoritative validator's array shape: a genuine array (not a
// subclass) carrying exactly its index keys, deep-frozen. The key set must
// be exactly 0..length-1 under Reflect.ownKeys, so non-enumerable extras or
// symbol keys reject the forged shape just like enumerable extras do.
function isPlainFrozenArray(value) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return false;
  if (!Object.isFrozen(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1) return false;
  for (const key of keys) {
    if (key === 'length') continue;
    const n = Number(key);
    if (!Number.isInteger(n) || n < 0 || n >= value.length || String(n) !== key) return false;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !('value' in desc)) return false;
  }
  return true;
}

// The authoritative validator shallow-copies plain-object knownTemplates items
// ({...item}) and builds the dict form from Object.keys, so non-enumerable
// and Symbol keys never reach the snapshot item level; nested sub-objects are
// passed through by reference and frozen in place. The forged-config fallback
// may therefore adopt a forged shape only when every level of the
// knownTemplates tree carries enumerable string data keys alone; any hidden
// key at the dict container, item, or nested-object level rejects adoption
// and engagement comes from the authoritative snapshot instead. Primitives
// pass through; non-plain object shapes (arrays or class instances at item
// level) are stricter-rejected by the fallback and likewise go through the
// validator, which passes them through verbatim.
function isForgedKnownTemplateItem(item) {
  if (item === null || typeof item !== 'object') return true;
  if (!isPlainFrozenObject(item)) return false;
  for (const key of Reflect.ownKeys(item)) {
    if (typeof key !== 'string') return false;
    const desc = Object.getOwnPropertyDescriptor(item, key);
    if (!desc || !('value' in desc) || !desc.enumerable) return false;
    if (!isForgedKnownTemplateItem(desc.value)) return false;
  }
  return true;
}

function isValidForgedBudget(budget) {
  if (budget === undefined) return true;
  if (!isPlainFrozenObject(budget)) return false;
  for (const key of Reflect.ownKeys(budget)) {
    if (!BUDGET_KEYS.includes(key)) return false;
  }
  if (budget.maxL3PerWindow !== undefined && (!Number.isInteger(budget.maxL3PerWindow) || budget.maxL3PerWindow < 0 || budget.maxL3PerWindow > 0xffffffff)) return false;
  for (const key of ['l3WindowMs', 'windowMs', 'pinDurationMs', 'maxFrameMs', 'maxWallToSettledMs']) {
    if (budget[key] !== undefined && (typeof budget[key] !== 'number' || !Number.isFinite(budget[key]) || budget[key] <= 0)) return false;
  }
  return true;
}

function isNormalizedOptInConfig(config, allowedGamesSet) {
  if (config && typeof config === 'object' && VALIDATED_CONFIGS.has(config)) return true;
  const allowed = allowedGamesSet || new Set(KNOWN_GAME_IDS);
  if (!isPlainFrozenObject(config)) return false;
  for (const key of Reflect.ownKeys(config)) {
    if (!NORMALIZED_ROOT_KEYS.includes(key)) return false;
  }
  if (config.version !== OPT_IN_SCHEMA_VERSION) return false;
  if (typeof config.enabled !== 'boolean') return false;
  if (!isPlainFrozenArray(config.enabledGames)) return false;
  for (const gameId of config.enabledGames) {
    if (!allowed.has(gameId)) return false;
  }
  if (config.gameId !== undefined && !allowed.has(config.gameId)) return false;
  if (!isValidForgedBudget(config.budget)) return false;
  if (!isPlainFrozenObject(config.components)) return false;
  for (const key of Reflect.ownKeys(config.components)) {
    if (typeof key !== 'string') return false;
    if (key.trim() === '' || key !== key.trim() || !IDENT_RE.test(key)) return false;
    if (RESERVED_COMPONENT_KEYS.has(key)) return false;
    const entry = config.components[key];
    if (!isPlainFrozenObject(entry)) return false;
    for (const k of Reflect.ownKeys(entry)) {
      if (!COMPONENT_KEYS.includes(k)) return false;
    }
    // Mirror the authoritative reserved-'enabled' rule: a normalized entry
    // under components.enabled is rejected unless it is exactly the disabled
    // sentinel the validator itself produces from the false/'off' shorthand.
    if (key === 'enabled') {
      const isDisabledSentinel = entry.templateId === '__disabled__'
        && entry.mode === 'off'
        && isPlainFrozenArray(entry.slots)
        && entry.slots.length === 0
        && Reflect.ownKeys(entry).length === 3;
      if (!isDisabledSentinel) return false;
    }
    if (typeof entry.templateId !== 'string' || entry.templateId.trim() === '' || entry.templateId !== entry.templateId.trim()) return false;
    if (!OPT_IN_MODES.includes(entry.mode)) return false;
    if (!isPlainFrozenArray(entry.slots)) return false;
    if (entry.mode === 'ir' && entry.slots.length === 0) return false;
    if (entry.l1Allowed !== undefined && typeof entry.l1Allowed !== 'boolean') return false;
    if (entry.fallbackEnabled !== undefined && typeof entry.fallbackEnabled !== 'boolean') return false;
    if (entry.fragmentSlotName !== undefined && (typeof entry.fragmentSlotName !== 'string' || entry.fragmentSlotName.trim() === '' || entry.fragmentSlotName !== entry.fragmentSlotName.trim())) return false;
    if (entry.knownTemplates !== undefined) {
      const kt = entry.knownTemplates;
      if (isPlainFrozenArray(kt)) {
        for (const item of kt) {
          if (!isForgedKnownTemplateItem(item)) return false;
        }
      } else if (isPlainFrozenObject(kt)) {
        for (const ktKey of Reflect.ownKeys(kt)) {
          if (typeof ktKey !== 'string') return false;
          const ktDesc = Object.getOwnPropertyDescriptor(kt, ktKey);
          if (!ktDesc || !('value' in ktDesc) || !ktDesc.enumerable) return false;
          if (!isForgedKnownTemplateItem(ktDesc.value)) return false;
        }
      } else {
        return false;
      }
    }
    const seen = new Set();
    for (const slot of entry.slots) {
      if (!isPlainFrozenObject(slot)) return false;
      for (const k of Reflect.ownKeys(slot)) {
        if (!SLOT_SPEC_KEYS.includes(k)) return false;
      }
      if (typeof slot.name !== 'string' || slot.name.trim() === '' || slot.name !== slot.name.trim()) return false;
      if (seen.has(slot.name)) return false;
      seen.add(slot.name);
      if (slot.type !== undefined && !ENGINE_SLOT_TYPES.includes(slot.type)) return false;
      if (slot.domKind !== undefined) {
        if (!WRITE_KINDS.includes(slot.domKind) || slot.domKind === 'innerHTML' || slot.domKind === 'scroll') return false;
        if (slot.type === 'text' && slot.domKind !== 'text') return false;
        if (slot.type === 'visibility' && slot.domKind !== 'visibility' && slot.domKind !== 'attr' && slot.domKind !== 'class') return false;
        if (slot.type === 'progress' && slot.domKind !== 'progress' && slot.domKind !== 'style' && slot.domKind !== 'attr') return false;
        if (slot.type === 'state' && slot.domKind !== 'state' && slot.domKind !== 'class' && slot.domKind !== 'attr') return false;
        if (slot.domKind === 'attr' && slot.attrName === undefined && slot.property === undefined) return false;
        if (slot.domKind === 'style' && slot.prop === undefined && slot.property === undefined) return false;
      }
      // Mirror validateSlotSpec field domains so a forged config cannot smuggle
      // slot values the authoritative validator would reject (M154-R2 P2-1; R3 residual).
      for (const key of ['attrName', 'property', 'prop', 'selector']) {
        const v = slot[key];
        if (v !== undefined && (typeof v !== 'string' || v.trim() === '' || v !== v.trim())) return false;
      }
      if (slot.target !== undefined && slot.target !== 'host' && slot.target !== 'root'
        && (typeof slot.target !== 'string' || slot.target.trim() === '' || slot.target !== slot.target.trim())) return false;
      if (slot.index !== undefined && (!Number.isInteger(slot.index) || slot.index < 0 || slot.index > 0xffffffff)) return false;
      if (slot.fixedWidth !== undefined && typeof slot.fixedWidth !== 'boolean') return false;
      if (slot.width !== undefined && (typeof slot.width !== 'number' || !Number.isFinite(slot.width) || slot.width <= 0)) return false;
      for (const key of ['stateMap', 'valueMap']) {
        const map = slot[key];
        if (map === undefined) continue;
        // Same data-descriptor helper as the containers above: manager reads
        // stateMap[String(raw)] directly on the write path, so a getter-valued
        // or hidden-key map must route to the authoritative snapshot instead
        // of being adopted forged (M154-R5 P2-2).
        if (!isPlainFrozenObject(map)) return false;
        for (const mapKey of Reflect.ownKeys(map)) {
          if (typeof mapKey !== 'string') return false;
          const val = map[mapKey];
          const ok = (typeof val === 'number' && Number.isInteger(val) && val >= 0 && val <= 0xffffffff)
            || typeof val === 'string' || typeof val === 'boolean';
          if (!ok) return false;
        }
      }
      if (slot.min !== undefined && (typeof slot.min !== 'number' || !Number.isFinite(slot.min) || slot.min < 0)) return false;
      if (slot.max !== undefined && (typeof slot.max !== 'number' || !Number.isFinite(slot.max) || slot.max < 0)) return false;
      if (slot.min !== undefined && slot.max !== undefined && slot.max < slot.min) return false;
    }
  }
  return true;
}

