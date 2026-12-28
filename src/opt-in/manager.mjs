import { createRuntime } from '../runtime/slots-update.mjs';
import { SET_F32, SET_U32 } from '../ir/slots.mjs';
import { resolveHandleRecord } from '../runtime/instances.mjs';
import {
  FALLBACK_REASON_CODES,
  L3_PIN_THRESHOLD,
  L3_WINDOW_MS,
  L3_RING_SIZE,
} from '../runtime/fallback.mjs';
import { classifyFragmentUpdate as defaultClassifyFragmentUpdate } from '../reconcile-ir/slot-fragment-bridge.mjs';
import {
  resolveComponentOptIn,
  validateOptInConfig,
} from './config.mjs';

export { FALLBACK_REASON_CODES, L3_WINDOW_MS, L3_PIN_THRESHOLD };

export const OPT_IN_MANAGER_VERSION = 1;

const STATE_MODES = new Set(['ir', 'reconcile', 'off']);

function defaultClock() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function isObject(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function safeErrorMessage(err) {
  try {
    if (err !== null && err !== undefined) {
      const message = err.message;
      if (typeof message === 'string' && message.length > 0) return message;
    }
  } catch { /* hostile error object: message read itself threw */ }
  try {
    return String(err);
  } catch {
    return 'unknown error';
  }
}

function safeReasonCodeOf(err) {
  try {
    return err ? err.reasonCode : undefined;
  } catch {
    return undefined;
  }
}

function safeStringKey(value) {
  try {
    return String(value);
  } catch {
    return 'unknown';
  }
}

function setMirrorValue(mirror, slotName, value) {
  Object.defineProperty(mirror, slotName, {
    value: value === 0 ? 0 : value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function copyMirror(mirror) {
  const copy = {};
  for (const key of Object.keys(mirror)) {
    Object.defineProperty(copy, key, {
      value: mirror[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

function isPlainObject(value) {
  if (!isObject(value) || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeReasonCode(value, fallback = FALLBACK_REASON_CODES.OTHER) {
  if (Number.isInteger(value) && value >= 0 && value < 12) return value === 0 ? 0 : value;
  if (typeof value === 'string') {
    const upper = value.trim().toUpperCase();
    if (Object.prototype.hasOwnProperty.call(FALLBACK_REASON_CODES, upper)) {
      return FALLBACK_REASON_CODES[upper];
    }
  }
  return fallback;
}

function isL3FailureResult(res) {
  if (res === null || res === undefined) return false;
  if (typeof res === 'string') {
    return res === 'fallbackL3' || res === 'fallback-l3' || res === 'L3';
  }
  if (typeof res !== 'object') return res === false;
  if (res.fallbackL3 === true || res.action === 'fallback-l3' || res.action === 'fallbackL3') return true;
  if (res.tier === 3 || res.tier === 'L3' || res.tier === 'l3') return true;
  if (res.ok === false && res.tier === undefined) return true;
  return false;
}

function isL2FailureValue(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'number') return value !== 0;
  if (isL3FailureResult(value)) return true;
  if (typeof value === 'object') {
    if (value.status !== undefined && value.status !== 0) return true;
    if (value.ok === false || value.fallback === true) return true;
    if (value.applied === false || value.domUpdated === false) return true;
  }
  return false;
}

function isFlushFailureValue(flushOut) {
  if (!flushOut || typeof flushOut !== 'object') return isL2FailureValue(flushOut);
  if (isL2FailureValue(flushOut)) return true;
  if (Array.isArray(flushOut.results)) {
    for (let i = 0; i < flushOut.results.length; i += 1) {
      if (isL2FailureValue(flushOut.results[i])) return true;
    }
  }
  return false;
}

function isThenable(value) {
  return Boolean(value && typeof value.then === 'function');
}

function textOfWrite(write) {
  if (write.text !== undefined) return write.text === null ? '' : String(write.text);
  if (write.value !== undefined) return write.value === null ? '' : String(write.value);
  if (write.textContent !== undefined) return write.textContent === null ? '' : String(write.textContent);
  return '';
}

function htmlOfWrite(write) {
  if (typeof write.html === 'string') return write.html;
  if (write.value !== undefined) return String(write.value);
  if (write.text !== undefined) return String(write.text);
  return '';
}

function toNumberValue(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const num = Number(value.trim());
    if (Number.isFinite(num)) return num;
  }
  return value;
}

function visibilityValueOf(write) {
  if (write.visible !== undefined) return write.visible;
  if (write.attrName === 'hidden' || write.name === 'hidden') {
    const v = write.value;
    if (v === null || v === false || v === 'false' || v === 0) return false;
    if (v !== undefined) return true;
  }
  if (write.attrName === 'aria-hidden') {
    const v = write.value;
    if (v === 'true' || v === true) return false;
    if (v === 'false' || v === false) return true;
  }
  if (write.value === 'none' || write.value === 'hidden') return false;
  if (write.value === 'block' || write.value === 'visible') return true;
  return write.value;
}

function looksLikeRootConfig(config) {
  return isPlainObject(config) && (
    config.components !== undefined
    || config.enabledGames !== undefined
    || config.version !== undefined
    || config.enabled !== undefined
    || config.schemaVersion !== undefined
  );
}

function isIrRuntimeDescriptor(descriptor) {
  return isPlainObject(descriptor)
    && typeof descriptor.templateId === 'string'
    && Array.isArray(descriptor.slots)
    && (Array.isArray(descriptor.fields) || isPlainObject(descriptor.fields));
}

export function createOptInManager(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createOptInManager: options must be an object');
  }

  const adapter = options.adapter || {};
  if (!isObject(adapter) || Array.isArray(adapter)) throw new TypeError('createOptInManager: options.adapter must be an object');

  const clock = options.clock !== undefined ? options.clock : defaultClock;
  if (typeof clock !== 'function') throw new TypeError('createOptInManager: options.clock must be a function');

  const allowedGames = options.allowedGames;
  const circuitCoordinator = options.circuitCoordinator || null;
  if (circuitCoordinator !== null && (!isObject(circuitCoordinator) || Array.isArray(circuitCoordinator))) {
    throw new TypeError('createOptInManager: options.circuitCoordinator must be an object when provided');
  }

  const l3WindowMs = Number.isFinite(options.l3WindowMs) && options.l3WindowMs > 0
    ? options.l3WindowMs
    : L3_WINDOW_MS;
  const l3PinThreshold = Number.isInteger(options.l3PinThreshold) && options.l3PinThreshold >= 0
    ? options.l3PinThreshold
    : L3_PIN_THRESHOLD;

  const slotMapperOption = options.slotMapper;
  if (slotMapperOption !== undefined && typeof slotMapperOption !== 'function') {
    throw new TypeError('createOptInManager: options.slotMapper must be a function');
  }
  const irApplyFnOption = options.irApplyFn;
  if (irApplyFnOption !== undefined && typeof irApplyFnOption !== 'function') {
    throw new TypeError('createOptInManager: options.irApplyFn must be a function');
  }
  const onTrace = typeof options.onTrace === 'function' ? options.onTrace : null;
  const onL2SetText = typeof options.onL2SetText === 'function' ? options.onL2SetText : null;
  const onL2Delta = typeof options.onL2Delta === 'function' ? options.onL2Delta : null;
  const layoutBridge = options.layoutBridge || null;
  const planReconcileFn = typeof options.planReconcile === 'function' ? options.planReconcile : undefined;
  const classifyFragmentFn = typeof options.classifyFragmentUpdate === 'function'
    ? options.classifyFragmentUpdate
    : defaultClassifyFragmentUpdate;
  const overrideMasterSwitchOption = options.overrideMasterSwitch === true;

  let managerConfig = options.config !== undefined
    ? validateOptInConfig(options.config, { allowedGames })
    : validateOptInConfig(undefined, { allowedGames });

  let cachedRuntime = options.runtime && typeof options.runtime === 'object' ? options.runtime : null;
  const runtimeFactory = typeof options.runtimeFactory === 'function'
    ? options.runtimeFactory
    : (typeof options.runtime === 'function' ? options.runtime : null);

  function getRuntime() {
    if (cachedRuntime) return cachedRuntime;
    if (runtimeFactory) {
      cachedRuntime = runtimeFactory(options.runtimeOptions);
    } else {
      cachedRuntime = createRuntime(options.runtimeOptions || {});
    }
    if (!cachedRuntime || typeof cachedRuntime.mountInstance !== 'function') {
      throw new Error('createOptInManager: runtime instance must provide mountInstance(templateId, initialFieldValues)');
    }
    return cachedRuntime;
  }

  const byKey = new Map();
  const byHost = new Map();
  let nextCircuitId = 1;
  let applyFnActiveDepth = 0;
  let activeFallbackOnce = null;

  const stats = {
    totalRegistered: 0,
    totalEngagedMounts: 0,
    totalBypassedRegistrations: 0,
    totalUnregistered: 0,
    l1Writes: 0,
    l2Writes: 0,
    l3FallbackEvents: 0,
    nativeWrites: 0,
    irApplyCalls: 0,
    l2ApplyCalls: 0,
    circuitOpened: 0,
    circuitResets: 0,
    caughtErrors: 0,
    telemetryErrors: 0,
    nativeWriteErrors: 0,
    fatalCaughtErrors: 0,
    reconcileFallbackCount: 0,
    reconcileStats: {
      attempted: 0,
      patchSlotsApplied: 0,
      keyedReconcileApplied: 0,
      noopSkipped: 0,
      nativeFallback: 0,
      reconcileError: 0,
      l3Rejected: 0,
    },
    dirtySlotProbes: 0,
    fullTreeScans: 0,
    maxDirtyProbeSize: 0,
  };

  function emitTrace(type, detail) {
    if (!onTrace) return;
    try {
      onTrace({ event: type, ...detail });
    } catch {
      // telemetry sink failures never break DOM behavior
    }
  }

  function nowMs() {
    const value = clock();
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`createOptInManager: clock must return a finite number, got ${safeStringKey(value)}`);
    }
    return value;
  }

  function safeNowMs() {
    try {
      return nowMs();
    } catch (err) {
      stats.telemetryErrors += 1;
      emitTrace('telemetry-clock-error', { message: safeErrorMessage(err) });
      return 0;
    }
  }

  function findEntry(componentKeyOrHost) {
    try {
      if (componentKeyOrHost === null || componentKeyOrHost === undefined) return null;
      if (typeof componentKeyOrHost === 'string' && byKey.has(componentKeyOrHost)) {
        return byKey.get(componentKeyOrHost);
      }
      if (byHost.has(componentKeyOrHost)) return byHost.get(componentKeyOrHost);
      if (isObject(componentKeyOrHost)) {
        let nestedKey;
        try {
          nestedKey = componentKeyOrHost.componentKey;
        } catch {
          return null;
        }
        if (typeof nestedKey === 'string' && nestedKey.length > 0 && byKey.has(nestedKey)) {
          return byKey.get(nestedKey);
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  function resolveRegistrationConfig(rawConfig, gameId, componentKey, templateDescriptor, callDescriptor) {
    const explicitOverride = (callDescriptor && callDescriptor.overrideMasterSwitch === true) || overrideMasterSwitchOption;

    if (rawConfig === undefined || rawConfig === null) {
      // No per-call config: resolved from managerConfig (which may have enabled=true via options.config / setConfig).
      return resolveComponentOptIn(managerConfig, gameId, componentKey, { allowedGames });
    }
    if (looksLikeRootConfig(rawConfig)) {
      // Caller explicitly supplied a full root opt-in config for this registration -> use its own enabled/enabledGames,
      // UNLESS overrideMasterSwitch is explicitly requested to override an explicit enabled:false on that root config.
      const validated = validateOptInConfig(rawConfig, { allowedGames });
      const resolved = resolveComponentOptIn(validated, gameId, componentKey, { allowedGames });
      const rootEnabled = rawConfig.enabled !== undefined ? rawConfig.enabled : rawConfig.optInEnabled;
      if (resolved.enabled) return resolved;
      if (explicitOverride && rootEnabled === false) {
        const component = Object.prototype.hasOwnProperty.call(validated.components, componentKey)
          ? validated.components[componentKey]
          : null;
        if (!component || component.mode === 'off') return resolved;
        if (!validated.enabledGames.includes(gameId)) return resolved;
        if (validated.gameId !== undefined && validated.gameId !== gameId) return resolved;
        return {
          enabled: true, engaged: true, mode: component.mode, status: 'engaged', reason: 'explicit-override',
          componentKey, gameId, templateId: component.templateId, slots: component.slots,
          l1Allowed: component.l1Allowed !== false, fallbackEnabled: component.fallbackEnabled !== false,
          component, config: validated,
        };
      }
      return resolved;
    }
    if (isPlainObject(rawConfig)) {
      // Inline COMPONENT-LEVEL config ({ mode, slots, ... } without root fields):
      // MUST AND with managerConfig.enabled — a disabled master switch cannot be bypassed by inline component config
      // unless caller explicitly passes overrideMasterSwitch: true.
      // Unknown inline keys are rejected (never silently dropped): a typo'd key such as
      // `enabledGamez` or an alien `gameId` must not quietly engage the component.
      const inlineAllowed = new Set(['templateId', 'mode', 'slots', 'l1Allowed', 'fallbackEnabled', 'knownTemplates', 'fragmentSlotName', 'enabled', 'enabledGames']);
      for (const key of Object.keys(rawConfig)) {
        if (!inlineAllowed.has(key)) {
          throw new Error(`registerComponent: inline config has unknown key '${key}'`);
        }
      }
      const compEnabled = rawConfig.enabled !== undefined ? rawConfig.enabled : true;
      const compGameAllowed = Array.isArray(rawConfig.enabledGames) ? rawConfig.enabledGames.includes(gameId) : true;
      const componentExplicitlyOff = !compEnabled || !compGameAllowed;
      const masterAllowed = managerConfig.enabled === true || explicitOverride;
      const combinedEnabled = masterAllowed && !componentExplicitlyOff;

      const compKey = componentKey || '__inline_component__';
      const realTemplateId = (templateDescriptor && typeof templateDescriptor === 'object' && templateDescriptor.templateId)
        ? templateDescriptor.templateId
        : (typeof templateDescriptor === 'string' && templateDescriptor.length > 0
          ? templateDescriptor
          : (rawConfig.templateId || 'inline-template'));
      const synthesized = {
        version: 1,
        enabled: true,
        enabledGames: [gameId],
        components: {
          [compKey]: {
            templateId: rawConfig.templateId || realTemplateId,
            mode: rawConfig.mode !== undefined ? rawConfig.mode : 'ir',
            slots: rawConfig.slots !== undefined ? rawConfig.slots : [],
            ...(rawConfig.l1Allowed !== undefined ? { l1Allowed: rawConfig.l1Allowed } : {}),
            ...(rawConfig.fallbackEnabled !== undefined ? { fallbackEnabled: rawConfig.fallbackEnabled } : {}),
            ...(rawConfig.knownTemplates !== undefined ? { knownTemplates: rawConfig.knownTemplates } : {}),
            ...(rawConfig.fragmentSlotName !== undefined ? { fragmentSlotName: rawConfig.fragmentSlotName } : {}),
          },
        },
      };
      const validated = validateOptInConfig(synthesized, { allowedGames });
      const resolved = resolveComponentOptIn(validated, gameId, compKey, { allowedGames });
      if (!combinedEnabled) {
        return {
          ...resolved,
          enabled: false,
          engaged: false,
          mode: 'off',
          status: 'bypassed-native',
          reason: componentExplicitlyOff ? 'component-disabled' : 'manager-master-disabled',
        };
      }
      if (explicitOverride && managerConfig.enabled !== true) {
        return { ...resolved, reason: 'explicit-override', overriddenByExplicitFlag: true };
      }
      return resolved;
    }
    throw new TypeError('registerComponent: config must be an opt-in config object or component config object');
  }

  function prepareSlotLookups(component) {
    const specs = component && Array.isArray(component.slots) ? component.slots : [];
    const byName = new Map();
    const byDomKey = new Map();
    for (const spec of specs) {
      byName.set(spec.name, spec);
      if (spec.attrName) byDomKey.set(`attr:${spec.attrName}`, spec);
      if (spec.prop || spec.property) byDomKey.set(`style:${spec.prop || spec.property}`, spec);
      if (spec.domKind && !byDomKey.has(`kind:${spec.domKind}`)) byDomKey.set(`kind:${spec.domKind}`, spec);
      if (!spec.domKind && spec.type && !byDomKey.has(`kind:${spec.type}`)) byDomKey.set(`kind:${spec.type}`, spec);
      if (spec.selector) byDomKey.set(`selector:${spec.selector}`, spec);
    }
    return { specs, byName, byDomKey };
  }

  function slotTypeOf(entry, slotName) {
    const spec = entry.slotLookup.byName.get(slotName);
    if (spec && spec.type) return spec.type;
    const rt = entry.runtime || cachedRuntime;
    if (rt && rt.registry && typeof rt.registry.has === 'function' && entry.templateId) {
      try {
        const template = rt.registry.get(entry.templateId);
        const slot = template.slotMap && template.slotMap.get(slotName);
        if (slot) return slot.type;
      } catch {
        // fall through to write kind inference
      }
    }
    if (entry.normalizedTemplate && entry.normalizedTemplate.slotMap) {
      const slot = entry.normalizedTemplate.slotMap.get(slotName);
      if (slot) return slot.type;
    }
    return null;
  }

  function findSpecForWrite(entry, write) {
    const kind = write.kind || write.type;
    if (write.slotName !== undefined && entry.slotLookup.byName.has(write.slotName)) {
      return entry.slotLookup.byName.get(write.slotName);
    }
    if (write.attrName || write.name) {
      const key = write.attrName || write.name;
      const hit = entry.slotLookup.byDomKey.get(`attr:${key}`);
      if (hit) return hit;
    }
    if (write.prop || write.property) {
      const hit = entry.slotLookup.byDomKey.get(`style:${write.prop || write.property}`);
      if (hit) return hit;
    }
    if (write.selector) {
      const hit = entry.slotLookup.byDomKey.get(`selector:${write.selector}`);
      if (hit) return hit;
    }
    const byKind = entry.slotLookup.byDomKey.get(`kind:${kind}`);
    if (byKind) return byKind;

    const typeForKind = kind === 'state' ? 'state' : (kind === 'progress' ? 'progress' : (kind === 'visibility' ? 'visibility' : (kind === 'text' ? 'text' : null)));
    if (typeForKind) {
      let only = null;
      for (const spec of entry.slotLookup.specs) {
        if (spec.domKind && spec.domKind !== kind) continue;
        const resolvedType = spec.type || slotTypeOf(entry, spec.name);
        if (resolvedType === typeForKind) {
          if (only) return null;
          only = spec;
        }
      }
      return only;
    }
    return null;
  }

  function buildDefaultSlotMapping(entry, write) {
    const spec = findSpecForWrite(entry, write);
    const slotName = write.slotName !== undefined
      ? write.slotName
      : (spec ? spec.name : undefined);
    if (typeof slotName !== 'string' || slotName.length === 0) return null;

    const kind = write.kind || write.type;
    let slotType = slotTypeOf(entry, slotName) || (spec && spec.type) || null;

    if (!slotType) {
      if (kind === 'text') slotType = 'text';
      else if (kind === 'state') slotType = 'state';
      else if (kind === 'visibility') slotType = 'visibility';
      else if (kind === 'progress') slotType = 'progress';
    }

    let value;
    let text;
    switch (slotType) {
      case 'text': {
        if (kind !== 'text' && write.text === undefined && write.value === undefined) {
          if (kind !== 'attr' || (write.attrName !== 'value' && write.attrName !== 'textContent')) return null;
        }
        text = textOfWrite(write);
        value = text;
        break;
      }
      case 'progress': {
        const rawProg = write.value !== undefined ? write.value : write.progress;
        if (typeof rawProg === 'string' && rawProg.trim().endsWith('%')) {
          const pct = Number(rawProg.trim().slice(0, -1));
          value = Number.isFinite(pct) ? pct / 100 : NaN;
        } else {
          value = toNumberValue(rawProg);
        }
        if (typeof value !== 'number' || !Number.isFinite(value)) return null;
        break;
      }
      case 'visibility': {
        value = visibilityValueOf(write);
        if (typeof value !== 'boolean' && value !== 0 && value !== 1) return null;
        break;
      }
      case 'state': {
        let raw = write.stateId !== undefined ? write.stateId : write.value;
        if (raw === undefined && write.className !== undefined) raw = write.className;
        const stateMap = (spec && (spec.stateMap || spec.valueMap)) || write.stateMap;
        if (stateMap && isPlainObject(stateMap) && Object.prototype.hasOwnProperty.call(stateMap, String(raw))) {
          raw = stateMap[String(raw)];
        }
        value = raw === 0 ? 0 : raw;
        if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) return null;
        break;
      }
      default:
        return null;
    }

    const methodBySlotType = {
      text: 'updateTextSlot',
      progress: 'updateProgressSlot',
      visibility: 'updateVisibilitySlot',
      state: 'updateStateSlot',
    };
    const method = methodBySlotType[slotType];
    if (!method) return null;

    const args = slotType === 'visibility'
      ? [slotName, value]
      : [slotName, value];

    return {
      kind: 'slot',
      slotName,
      slotType,
      method,
      args,
      value,
      text: slotType === 'text' ? text : undefined,
    };
  }

  function normalizeCustomMapping(rawMapping, entry, write) {
    if (rawMapping === null || rawMapping === undefined || rawMapping === false) return null;
    if (typeof rawMapping === 'string') {
      return buildDefaultSlotMapping(entry, { ...write, slotName: rawMapping });
    }
    if (!isPlainObject(rawMapping)) {
      throw new TypeError('slotMapper must return an object, string slotName, or null');
    }
    if (rawMapping.unsupported === true || rawMapping.tier === 3 || rawMapping.fallbackL3 === true) {
      return { kind: 'l3', reason: rawMapping.reason || 'slot-mapper-l3', reasonCode: normalizeReasonCode(rawMapping.reasonCode, FALLBACK_REASON_CODES.BRIDGE_REJECT) };
    }
    const slotName = rawMapping.slotName !== undefined ? rawMapping.slotName : write.slotName;
    if (typeof slotName !== 'string' || slotName.length === 0) return null;
    const slotType = rawMapping.slotType || slotTypeOf(entry, slotName) || rawMapping.type || 'text';
    const methodBySlotType = {
      text: 'updateTextSlot',
      progress: 'updateProgressSlot',
      visibility: 'updateVisibilitySlot',
      state: 'updateStateSlot',
    };
    const method = rawMapping.method || methodBySlotType[slotType];
    if (!method) return null;
    let value = rawMapping.value !== undefined ? rawMapping.value : rawMapping.text;
    if (value === undefined && write.value !== undefined) value = write.value;
    const args = Array.isArray(rawMapping.args) ? rawMapping.args : [slotName, value];
    const extra = copyMirror(rawMapping);
    for (const key of ['kind', 'slotName', 'slotType', 'type', 'method', 'args', 'value', 'text', 'tier', 'unsupported', 'fallbackL3']) {
      delete extra[key];
    }
    return {
      ...extra,
      kind: 'slot',
      slotName,
      slotType,
      method,
      args,
      value,
      text: slotType === 'text' ? String(value) : undefined,
    };
  }

  function mapWriteToSlot(entry, write) {
    if (typeof entry.slotMapper === 'function') {
      const custom = entry.slotMapper(write, buildSlotContext(entry));
      if (custom !== undefined) return normalizeCustomMapping(custom, entry, write);
    }
    if (typeof slotMapperOption === 'function') {
      const custom = slotMapperOption(write, buildSlotContext(entry));
      if (custom !== undefined) return normalizeCustomMapping(custom, entry, write);
    }
    return buildDefaultSlotMapping(entry, write);
  }

  function buildSlotContext(entry) {
    return {
      componentKey: entry.componentKey,
      gameId: entry.gameId,
      host: entry.host,
      handle: entry.handle,
      runtime: entry.runtime,
      mode: entry.mode,
      tier: entry.currentTier,
      pinnedL3: entry.pinnedL3,
      slotValues: entry.slotMirror,
      templateId: entry.templateId,
    };
  }

  function mountHandleForEntry(entry) {
    const rt = entry.runtime || getRuntime();
    entry.runtime = rt;

    if (entry.providedHandle !== undefined && entry.providedHandle !== null && !entry.providedHandleUsed) {
      entry.handle = entry.providedHandle;
      entry.providedHandleUsed = true;
      entry.ownsHandle = false;
      entry.handleMounted = true;
      return entry.handle;
    }

    const templateId = entry.templateId || (isPlainObject(entry.rawTemplateDescriptor) && entry.rawTemplateDescriptor.templateId);
    const baseFieldInit = buildInitialFieldPreset(entry, rt);
    let handle = null;
    try {
      handle = rt.mountInstance(templateId, baseFieldInit);
      if (rt.tierController && typeof rt.tierController.attach === 'function') {
        try { rt.tierController.attach(handle); } catch { stats.telemetryErrors += 1; }
      }
      entry.handle = handle;
      entry.ownsHandle = true;
      entry.handleMounted = true;

      if (layoutBridge && typeof layoutBridge.attach === 'function' && !entry.l2Attached) {
        const l2Id = entry.l2InstanceId;
        const attached = layoutBridge.attach(l2Id, entry.rawTemplateDescriptor || templateId, {
          instanceId: l2Id,
          handle,
          instance: handle,
          templateId,
        });
        entry.l2Attached = true;
        if (attached && attached.instanceId !== undefined) entry.l2BridgeId = attached.instanceId;
        else entry.l2BridgeId = l2Id;
      }
      return handle;
    } catch (err) {
      if (handle && entry.ownsHandle) {
        try { rt.unmountInstance(handle); } catch { /* best-effort rollback */ }
      }
      if (entry.l2Attached && layoutBridge && typeof layoutBridge.detach === 'function') {
        try { layoutBridge.detach(entry.l2InstanceId); } catch { /* best-effort rollback */ }
      }
      entry.l2Attached = false;
      entry.l2BridgeId = undefined;
      entry.handle = null;
      entry.handleMounted = false;
      entry.ownsHandle = false;
      throw err;
    }
  }

  function buildInitialFieldPreset(entry, rt) {
    if (entry.mirrorInitialized) {
      return buildFieldPresetFromMirror(entry, rt);
    }
    const init = entry.initialSlotValues;
    if (!init) return undefined;
    try {
      const template = rt.registry && typeof rt.registry.get === 'function' ? rt.registry.get(entry.templateId) : null;
      return template ? filterInitialFieldValues(template, init, entry, rt) : undefined;
    } catch {
      return undefined;
    }
  }

  function filterInitialFieldValues(template, initialSlotValues, entry, rt) {
    if (!initialSlotValues) return undefined;
    const out = {};
    for (const key of Object.keys(initialSlotValues)) {
      if (template.fieldMap && template.fieldMap.has(key)) {
        out[key] = initialSlotValues[key];
      } else if (template.slotMap && template.slotMap.has(key)) {
        const slot = template.slotMap.get(key);
        const val = initialSlotValues[key];
        if (slot.type === 'text' && typeof val === 'string' && slot.fieldName) {
          if (typeof rt.advanceProvider === 'function') {
            try {
              const measured = rt.advanceProvider(val, {
                templateId: template.templateId,
                slotName: slot.name,
                slot,
              });
              const width = typeof measured === 'number' ? measured : (measured && measured.width);
              if (typeof width === 'number' && Number.isFinite(width)) out[slot.fieldName] = width;
            } catch {
              // fall through: mount without width preset, seedInitialSlots handles it
            }
          }
        } else if (slot.type === 'progress' && typeof val === 'number' && slot.fieldName) {
          out[slot.fieldName] = val;
        } else if (slot.type === 'state' && Number.isInteger(val) && slot.fieldName) {
          out[slot.fieldName] = val;
        } else if (slot.type === 'visibility' && slot.fieldName === 'visibleFlag') {
          out.visibleFlag = val === true || val === 1 ? 1 : 0;
        }
      }
    }
    return out;
  }

  function ensureTemplateRegistered(rt, templateDescriptor, preferredTemplateId) {
    if (isIrRuntimeDescriptor(templateDescriptor)) {
      const realId = templateDescriptor.templateId;
      if (rt.registry && typeof rt.registry.has === 'function') {
        if (!rt.registry.has(realId) && typeof rt.registry.register === 'function') {
          rt.registry.register(templateDescriptor);
        }
      }
      if (preferredTemplateId && preferredTemplateId !== realId) {
        emitTrace('template-id-alias', { alias: preferredTemplateId, templateId: realId });
      }
      return realId;
    }
    if (typeof templateDescriptor === 'string' && templateDescriptor.length > 0) return templateDescriptor;
    return preferredTemplateId || (templateDescriptor && templateDescriptor.templateId);
  }

  function releaseEntryHandle(entry, reason = 'release') {
    let released = false;
    if (entry.handle) {
      const handle = entry.handle;
      if (entry.ownsHandle && entry.handleMounted && entry.runtime && typeof entry.runtime.unmountInstance === 'function') {
        try {
          entry.runtime.unmountInstance(handle);
          released = true;
        } catch (err) {
          emitTrace('unmount-error', { componentKey: entry.componentKey, message: safeErrorMessage(err), reason });
        }
      } else if (typeof handle.unmount === 'function') {
        try { handle.unmount(); released = true; } catch { /* best-effort dispose */ }
      } else if (typeof handle.dispose === 'function') {
        try { handle.dispose(); released = true; } catch { /* best-effort dispose */ }
      }
    }
    if (entry.l2Attached && layoutBridge && typeof layoutBridge.detach === 'function') {
      try {
        layoutBridge.detach(entry.l2InstanceId);
      } catch { /* best-effort detach */ }
      entry.l2Attached = false;
      entry.l2BridgeId = undefined;
    }
    if (entry.runtime && entry.runtime.tierController && entry.runtimeHandleForTier) {
      try {
        entry.runtime.tierController.detach(entry.runtimeHandleForTier);
      } catch { /* best-effort */ }
    }
    entry.handle = null;
    entry.handleMounted = false;
    entry.ownsHandle = false;
    return released;
  }

  function isPinnedNow(entry) {
    if (entry.pinnedL3) return true;
    if (circuitCoordinator && typeof circuitCoordinator.isPinned === 'function') {
      try {
        if (typeof circuitCoordinator.recordL3Fallback === 'function' || circuitCoordinator.beforeUpdate) {
          if (circuitCoordinator.isPinned(entry.componentKey)) {
            entry.pinnedL3 = true;
            return true;
          }
        }
      } catch {
        // ignore external coordinator probe errors; internal flag remains authoritative
      }
    }
    return false;
  }

  function isSameTierControllerAsCoordinator(entry) {
    if (!circuitCoordinator) return false;
    const rtTc = (entry && entry.runtime && entry.runtime.tierController) || (cachedRuntime && cachedRuntime.tierController) || null;
    return Boolean(rtTc && circuitCoordinator === rtTc);
  }

  function computeInternalRingWindow(entry, ts) {
    const ring = entry.l3Timestamps;
    ring[entry.l3RingPtr] = ts;
    entry.l3RingPtr = (entry.l3RingPtr + 1) % L3_RING_SIZE;
    let inWindow = 0;
    for (let i = 0; i < L3_RING_SIZE; i += 1) {
      const t = ring[i];
      if (!Number.isNaN(t) && ts - t >= 0 && ts - t < l3WindowMs) inWindow += 1;
    }
    return inWindow;
  }

  function applyInternalL3Bookkeeping(entry, ts) {
    const inWindow = computeInternalRingWindow(entry, ts);
    stats.l3FallbackEvents += 1;
    entry.l3FallbackTotal += 1;
    let circuitOpened = false;
    if (!entry.pinnedL3 && entry.fallbackEnabled !== false && inWindow > l3PinThreshold) {
      entry.pinnedL3 = true;
      entry.pinnedAt = ts;
      circuitOpened = true;
      stats.circuitOpened += 1;
    }
    return { inWindow, circuitOpened };
  }

  function notifyExternalCoordinatorL3(entry, reasonCode, reason, ts) {
    let externalPinned = false;
    if (!circuitCoordinator) return { externalPinned: false, alreadyRecordedOnTierController: false };
    const isRuntimeTc = isSameTierControllerAsCoordinator(entry);

    if (typeof circuitCoordinator.recordL3Fallback === 'function') {
      try {
        const out = circuitCoordinator.recordL3Fallback(entry.componentKey, reasonCode, {
          componentKey: entry.componentKey,
          gameId: entry.gameId,
          reason,
          reasonCode,
          timestamp: ts,
        });
        if (out && typeof out === 'object') {
          externalPinned = out.pinned === true || out.pinnedL3 === true || out.circuitOpened === true || out.action === 'bypass-l3';
        }
      } catch (err) {
        stats.telemetryErrors += 1;
        emitTrace('coordinator-error', { method: 'recordL3Fallback', message: safeErrorMessage(err) });
      }
      return { externalPinned, alreadyRecordedOnTierController: false };
    }

    if (typeof circuitCoordinator.recordTier === 'function') {
      try {
        const target = tierTargetForCoordinator(entry);
        const out = circuitCoordinator.recordTier(target, 3, reasonCode);
        if (out && out.pinnedL3) externalPinned = true;
      } catch (err) {
        stats.telemetryErrors += 1;
        emitTrace('coordinator-error', { method: 'recordTier', message: safeErrorMessage(err) });
      }
      return { externalPinned, alreadyRecordedOnTierController: isRuntimeTc };
    }

    if (typeof circuitCoordinator.classifyResult === 'function') {
      try {
        const out = circuitCoordinator.classifyResult(entry.componentKey, { tier: 3, reason, reasonCode });
        if (out && (out.pinnedL3 || out.pinned || out.circuitOpened)) externalPinned = true;
      } catch (err) {
        stats.telemetryErrors += 1;
        emitTrace('coordinator-error', { method: 'classifyResult', message: safeErrorMessage(err) });
      }
    }
    return { externalPinned, alreadyRecordedOnTierController: false };
  }

  function mirrorRuntimeTierControllerL3(entry, reasonCode, alreadyRecorded) {
    if (alreadyRecorded) return;
    if (entry && entry.runtime && entry.runtime.tierController && entry.handle) {
      if (isSameTierControllerAsCoordinator(entry)) return;
      try {
        entry.runtime.tierController.attach(entry.handle);
        entry.runtime.tierController.recordTier(entry.handle, 3, reasonCode);
      } catch (err) {
        stats.telemetryErrors += 1;
        emitTrace('tier-telemetry-error', { message: safeErrorMessage(err) });
      }
    }
  }

  function tierTargetForCoordinator(entry) {
    if (entry.runtimeHandleForTier) return entry.runtimeHandleForTier;
    if (entry.handle && typeof entry.handle === 'object' && Number.isInteger(entry.handle.slotId)) return entry.handle;
    return { slotId: entry.circuitSlotId };
  }

  function clearEntryPin(entry, reason = 'unpin') {
    const wasPinned = Boolean(entry.pinnedL3);
    entry.pinnedL3 = false;
    entry.pinnedAt = null;
    entry.l3Timestamps.fill(NaN);
    entry.l3RingPtr = 0;
    entry.runtimeHandleForTier = entry.handle && typeof entry.handle === 'object' && Number.isInteger(entry.handle.slotId)
      ? entry.handle
      : null;

    if (entry.runtime && entry.runtime.tierController && entry.handle) {
      try {
        entry.runtime.tierController.detach(entry.handle);
        entry.runtime.tierController.attach(entry.handle);
        entry.runtimeHandleForTier = entry.handle;
      } catch (err) {
        stats.telemetryErrors += 1;
      }
    }

    if (circuitCoordinator && !isSameTierControllerAsCoordinator(entry)) {
      try {
        const isTierLike = typeof circuitCoordinator.recordTier === 'function' && !circuitCoordinator.beforeUpdate;
        const target = isTierLike ? tierTargetForCoordinator(entry) : entry.componentKey;
        if (typeof circuitCoordinator.detach === 'function') {
          circuitCoordinator.detach(target);
        } else if (typeof circuitCoordinator.unpinInstance === 'function') {
          circuitCoordinator.unpinInstance(entry.componentKey);
        } else if (typeof circuitCoordinator.resetInstance === 'function') {
          circuitCoordinator.resetInstance(entry.componentKey);
        }
      } catch (err) {
        stats.telemetryErrors += 1;
      }
    }

    if (wasPinned) stats.circuitResets += 1;
    emitTrace('unpin', { componentKey: entry.componentKey, reason, wasPinned });
    return wasPinned;
  }

  function writeNativeToAdapter(entryOrHost, write, routeReason) {
    const host = entryOrHost && entryOrHost.host !== undefined && byKey.get(entryOrHost.componentKey) === entryOrHost
      ? entryOrHost.host
      : entryOrHost;
    stats.nativeWrites += 1;
    if (typeof adapter.writeNative === 'function') {
      return adapter.writeNative(host, write);
    }
    if (typeof adapter.writeFallback === 'function') {
      return adapter.writeFallback(host, write);
    }
    if (typeof adapter.applyDomWrite === 'function') {
      return adapter.applyDomWrite(host, write);
    }
    throw new Error(`createOptInManager: adapter must implement writeNative(host, write) to route native write (${routeReason})`);
  }

  function tryWriteNativeSafely(entryOrHost, write, routeReason) {
    try {
      const result = writeNativeToAdapter(entryOrHost, write, routeReason);
      return { ok: true, result };
    } catch (err) {
      stats.nativeWriteErrors += 1;
      const message = safeErrorMessage(err);
      emitTrace('l3-native-write-error', { message });
      return { ok: false, errorMessage: message };
    }
  }

  function recordNativeMirror(entry, write) {
    if (!entry || !write) return;
    entry.nativeWriteCount += 1;
    // ANY native write means DOM may have changed outside IR reconcile slot tracking:
    // invalidate reconcile structural baseline so next reconcile innerHTML does not patch-slots over untracked DOM.
    entry.reconcileBaselineValid = false;
    if (write.kind === 'innerHTML') {
      entry.lastHtml = htmlOfWrite(write);
    }
    try {
      const mapping = buildDefaultSlotMapping(entry, write);
      if (mapping && mapping.slotName) {
        setMirrorValue(entry.slotMirror, mapping.slotName, mapping.value);
      }
    } catch {
      // mirror update is best-effort
    }
  }

  function notifyIrAppliedToAdapter(entry, write, mapping, tier, runtimeResult) {
    const payload = {
      componentKey: entry.componentKey,
      gameId: entry.gameId,
      slotName: mapping ? mapping.slotName : write.slotName,
      slotType: mapping ? mapping.slotType : undefined,
      value: mapping ? mapping.value : undefined,
      text: mapping ? mapping.text : undefined,
      tier,
      mode: entry.mode,
      write,
      mapping,
      runtimeResult,
      slotValues: copyMirror(entry.slotMirror),
    };
    if (tier === 2 && typeof adapter.onL2Update === 'function') {
      return adapter.onL2Update(entry.host, payload);
    }
    if (typeof adapter.onIrSlotUpdate === 'function') {
      return adapter.onIrSlotUpdate(entry.host, payload);
    }
    if (typeof adapter.applyIrUpdate === 'function') {
      return adapter.applyIrUpdate(entry.host, payload);
    }
    if (typeof adapter.writeIr === 'function') {
      return adapter.writeIr(entry.host, payload);
    }
    return undefined;
  }

  function handleL3Fallback(entry, write, reasonCode, reason, extra = {}) {
    if (activeFallbackOnce) {
      return activeFallbackOnce(entry, write, reasonCode, reason, extra);
    }
    return handleL3FallbackInner(entry, write, reasonCode, reason, extra);
  }

  function handleL3FallbackInner(entry, write, reasonCode, reason, extra = {}) {
    const normalizedCode = normalizeReasonCode(reasonCode, FALLBACK_REASON_CODES.OTHER);

    if (entry && entry._inL3Handling) {
      return {
        tier: 3,
        mode: entry.mode,
        status: entry.status,
        engaged: entry.engagedPolicy,
        pinned: Boolean(entry.pinnedL3),
        pinnedL3: Boolean(entry.pinnedL3),
        circuitOpened: false,
        reason,
        reasonCode: normalizedCode,
        routedTo: 'native',
        fallback: true,
        nativeFallback: true,
        deduplicated: true,
      };
    }

    if (entry) entry._inL3Handling = true;
    let nativeWriteRes;
    let pinInfo = {
      pinned: entry ? Boolean(entry.pinnedL3) : false,
      pinnedL3: entry ? Boolean(entry.pinnedL3) : false,
      circuitOpened: false,
      l3EventsInWindow: 0,
    };

    try {
      recordNativeMirror(entry, write);
      nativeWriteRes = tryWriteNativeSafely(entry, write, 'l3-fallback');
      if (entry) entry.currentTier = 3;

      const ts = safeNowMs();
      if (entry) {
        try {
          entry.lastReasonCode = normalizedCode;
          const local = applyInternalL3Bookkeeping(entry, ts);
          pinInfo = { pinned: entry.pinnedL3, pinnedL3: entry.pinnedL3, circuitOpened: local.circuitOpened, l3EventsInWindow: local.inWindow };
        } catch (err) {
          stats.telemetryErrors += 1;
        }
      }

      try {
        const coordinatorRes = notifyExternalCoordinatorL3(entry, normalizedCode, reason, ts);
        if (coordinatorRes.externalPinned && entry && !entry.pinnedL3 && entry.fallbackEnabled !== false) {
          entry.pinnedL3 = true;
          entry.pinnedAt = ts;
          if (!pinInfo.circuitOpened) {
            pinInfo.circuitOpened = true;
            stats.circuitOpened += 1;
          }
          pinInfo.pinned = true;
          pinInfo.pinnedL3 = true;
        }
        mirrorRuntimeTierControllerL3(entry, normalizedCode, coordinatorRes.alreadyRecordedOnTierController);
      } catch (err) {
        stats.telemetryErrors += 1;
      }

      try { stats.dirtySlotProbes += 1; } catch { /* ignore */ }
    } finally {
      if (entry) entry._inL3Handling = false;
    }

    const result = {
      tier: 3,
      mode: entry ? entry.mode : 'off',
      status: entry ? entry.status : 'native',
      engaged: entry ? entry.engagedPolicy : false,
      pinned: pinInfo.pinned,
      pinnedL3: pinInfo.pinnedL3,
      circuitOpened: pinInfo.circuitOpened,
      l3EventsInWindow: pinInfo.l3EventsInWindow,
      reason,
      reasonCode: normalizedCode,
      routedTo: 'native',
      fallback: true,
      nativeFallback: true,
      nativeResult: nativeWriteRes ? nativeWriteRes.result : undefined,
      ...extra,
    };
    if (nativeWriteRes && !nativeWriteRes.ok) {
      result.nativeWriteFailed = true;
      result.nativeError = nativeWriteRes.errorMessage;
    }
    emitTrace('l3-fallback', { componentKey: entry && entry.componentKey, reason, reasonCode: normalizedCode, pinned: result.pinnedL3 });
    return result;
  }

  function markDirtySlot(entry, slotName) {
    if (typeof slotName === 'string' && slotName.length > 0) {
      entry.dirtySlots.add(slotName);
    }
  }

  function attemptIrWrite(entry, write, mapping) {
    const rt = entry.runtime;
    const handle = entry.handle;
    const allowL1 = entry.l1Allowed !== false;

    const defaultExecutor = () => {
      if (!rt || typeof rt[mapping.method] !== 'function') {
        throw new Error(`runtime does not implement ${mapping.method}`);
      }
      if (applyFnActiveDepth === 0) stats.irApplyCalls += 1;
      return rt[mapping.method](handle, ...mapping.args);
    };

    let irResult;
    const applyFn = entry.irApplyFn || irApplyFnOption;
    if (typeof applyFn === 'function') {
      applyFnActiveDepth += 1;
      stats.irApplyCalls += 1;
      try {
        irResult = applyFn({
          runtime: rt,
          handle,
          componentKey: entry.componentKey,
          slotName: mapping.slotName,
          slotType: mapping.slotType,
          method: mapping.method,
          args: mapping.args.slice(),
          value: mapping.value,
          text: mapping.text,
          write,
        }, defaultExecutor);
      } finally {
        applyFnActiveDepth -= 1;
      }
      if (isThenable(irResult)) {
        throw new Error('createOptInManager: async irApplyFn is not supported; applyDomWrite is synchronous');
      }
      if (irResult === undefined || irResult === null) {
        irResult = { tier: 1, reason: 'ok', changed: true, customApply: true };
      }
    } else {
      if (!allowL1) {
        irResult = {
          tier: 2,
          reason: 'l1-disallowed-by-config',
          reasonCode: FALLBACK_REASON_CODES.L1_ADMISSION_FAIL,
          changed: false,
        };
      } else {
        irResult = defaultExecutor();
      }
    }

    if (isL3FailureResult(irResult)) {
      const reasonCode = irResult && typeof irResult === 'object' ? irResult.reasonCode : undefined;
      const reason = irResult && typeof irResult === 'object' && irResult.reason
        ? String(irResult.reason)
        : 'ir-fallback-l3';
      return handleL3Fallback(entry, write, normalizeReasonCode(reasonCode, FALLBACK_REASON_CODES.OTHER), reason, { irResult });
    }

    const tier = irResult && typeof irResult === 'object' && irResult.tier !== undefined
      ? Number(irResult.tier)
      : 1;

    if (tier === 1 && !(irResult && irResult.blocked)) {
      setMirrorValue(entry.slotMirror, mapping.slotName, mapping.value);
      entry.currentTier = 1;
      entry.lastReason = irResult && irResult.reason ? irResult.reason : 'ok';
      stats.l1Writes += 1;
      markDirtySlot(entry, mapping.slotName);
      notifyIrAppliedToAdapter(entry, write, mapping, 1, irResult);
      if (write.kind === 'innerHTML') entry.lastHtml = htmlOfWrite(write);
      emitTrace('l1-write', { componentKey: entry.componentKey, slotName: mapping.slotName });
      return {
        tier: 1,
        mode: entry.mode,
        engaged: true,
        pinned: false,
        pinnedL3: false,
        reason: entry.lastReason,
        slotName: mapping.slotName,
        value: mapping.value === 0 ? 0 : mapping.value,
        changed: irResult && irResult.changed !== undefined ? Boolean(irResult.changed) : true,
        runtimeResult: irResult,
        result: irResult,
      };
    }

    // tier 2 or blocked L1 → L2
    if (irResult && irResult.blocked && entry.pinnedL3) {
      return handleL3Fallback(entry, write, FALLBACK_REASON_CODES.CIRCUIT_OPEN, 'circuit-open', { irResult });
    }

    return attemptL2Write(entry, write, mapping, irResult);
  }

  function syncTextSoAAfterWrite(entry, slotName, text, explicitWidth) {
    // Keep M20 SoA (width + contentId) and slotText in sync with the text we just applied (L1, L2, or remount).
    const rt = entry.runtime;
    const handle = entry.handle;
    if (!rt || !handle || typeof text !== 'string') return;
    try {
      let tpl = null;
      if (rt.registry && typeof rt.registry.get === 'function') {
        try { tpl = rt.registry.get(entry.templateId); } catch { tpl = null; }
      }
      const slotDef = tpl && tpl.slotMap ? tpl.slotMap.get(slotName) : null;
      if (!slotDef || slotDef.type !== 'text') return;

      let width = typeof explicitWidth === 'number' && Number.isFinite(explicitWidth) ? explicitWidth : null;
      if (width === null && typeof rt.advanceProvider === 'function') {
        try {
          const measured = rt.advanceProvider(text, {
            handle,
            templateId: tpl.templateId,
            slotName: slotDef.name,
            slot: slotDef,
          });
          const rawW = typeof measured === 'number' ? measured : (measured && measured.width);
          if (typeof rawW === 'number' && Number.isFinite(rawW)) width = Math.fround(rawW);
        } catch { /* leave width null */ }
      }

      let contentId = rt.contentIntern && typeof rt.contentIntern.get === 'function'
        ? rt.contentIntern.get(text)
        : undefined;
      if (contentId === undefined) {
        contentId = typeof rt.nextContentId === 'number' ? rt.nextContentId : 1;
        rt.nextContentId = contentId + 1;
        if (rt.contentIntern && typeof rt.contentIntern.set === 'function') rt.contentIntern.set(text, contentId);
      }

      const ops = [];
      if (width !== null && slotDef.fieldOffset !== null && slotDef.fieldOffset !== undefined) {
        ops.push([SET_F32, slotDef.fieldOffset, Math.fround(width)]);
      }
      if (slotDef.contentFieldOffset !== null && slotDef.contentFieldOffset !== undefined) {
        ops.push([SET_U32, slotDef.contentFieldOffset, contentId]);
      }
      if (ops.length > 0 && typeof rt.writeSlotOps === 'function') {
        rt.writeSlotOps(handle, ops);
      }
      try {
        const rec = resolveHandleRecord(handle);
        if (rec && Array.isArray(rec.slotText) && Number.isInteger(slotDef.index) && slotDef.index >= 0) {
          rec.slotText[slotDef.index] = text;
        }
      } catch { /* non-InstanceStore handle (custom runtime mock) */ }
      return contentId;
    } catch (err) {
      stats.telemetryErrors += 1;
      return undefined;
    }
  }

  function attemptL2Write(entry, write, mapping, l1Result) {
    const reasonCode = l1Result && l1Result.reasonCode !== undefined
      ? l1Result.reasonCode
      : FALLBACK_REASON_CODES.L1_ADMISSION_FAIL;
    const l2Reason = l1Result && l1Result.reason ? l1Result.reason : 'l1-admission-fail';
    stats.l2ApplyCalls += 1;

    try {
      let l2Out;
      let flushOut;
      let handled = false;
      let usedBridge = false;

      if (typeof entry.onL2SetText === 'function' || (onL2SetText && (mapping.slotType === 'text' || write.kind === 'text'))) {
        const fn = entry.onL2SetText || onL2SetText;
        l2Out = fn(mapping.text !== undefined ? mapping.text : mapping.value, {
          componentKey: entry.componentKey,
          gameId: entry.gameId,
          host: entry.host,
          runtime: entry.runtime,
          handle: entry.handle,
          slotName: mapping.slotName,
          text: mapping.text,
          value: mapping.value,
          write,
          reason: l2Reason,
          l1Result,
        });
        handled = true;
      } else if (entry.onL2Delta || onL2Delta) {
        const fn = entry.onL2Delta || onL2Delta;
        l2Out = fn({
          componentKey: entry.componentKey,
          gameId: entry.gameId,
          host: entry.host,
          runtime: entry.runtime,
          handle: entry.handle,
          slotName: mapping.slotName,
          changedSlots: [mapping.slotName],
          value: mapping.value,
          write,
          reason: l2Reason,
          l1Result,
        });
        handled = true;
      } else if (layoutBridge && entry.templateId) {
        usedBridge = true;
        const l2Id = entry.l2InstanceId;
        if (!entry.l2Attached && typeof layoutBridge.attach === 'function') {
          const attached = layoutBridge.attach(l2Id, entry.rawTemplateDescriptor || entry.templateId, {
            instanceId: l2Id,
            handle: entry.handle,
            instance: entry.handle,
            templateId: entry.templateId,
          });
          entry.l2Attached = true;
          if (attached && attached.instanceId !== undefined) entry.l2BridgeId = attached.instanceId;
          else entry.l2BridgeId = l2Id;
        }
        const targetId = entry.l2BridgeId !== undefined ? entry.l2BridgeId : l2Id;
        if (typeof layoutBridge.markStyleChange === 'function') {
          l2Out = layoutBridge.markStyleChange(targetId, {
            kind: 'layout',
            changedSlots: [{ name: mapping.slotName, value: mapping.value }],
            reason: l2Reason,
          });
          if (!isL2FailureValue(l2Out) && typeof layoutBridge.flush === 'function') {
            flushOut = layoutBridge.flush('opt-in-l2');
          }
        } else if (typeof layoutBridge.applyDelta === 'function') {
          l2Out = layoutBridge.applyDelta(targetId, [{ name: mapping.slotName, slotName: mapping.slotName, value: mapping.value }]);
          if (!isL2FailureValue(l2Out) && typeof layoutBridge.flush === 'function') {
            flushOut = layoutBridge.flush('opt-in-l2');
          }
        }
        handled = true;
      }

      // P2-2: inspect numeric status codes, status !== 0 objects, ok:false/fallback:true, and flush().results failures.
      const l2Failed = !handled
        || isL2FailureValue(l2Out)
        || (usedBridge && isFlushFailureValue(flushOut));

      if (l2Failed) {
        const errSource = isL2FailureValue(l2Out) ? l2Out : (usedBridge && isFlushFailureValue(flushOut) ? flushOut : null);
        const code = errSource && typeof errSource === 'object' && errSource.reasonCode !== undefined
          ? normalizeReasonCode(errSource.reasonCode, reasonCode)
          : normalizeReasonCode(reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
        const why = !handled
          ? `l2-unavailable:${l2Reason}`
          : `l2-failed:${l2Reason}${typeof errSource === 'number' ? `:status=${errSource}` : ''}`;
        return handleL3Fallback(entry, write, code, why, { l1Result, l2Result: l2Out, l2FlushResult: flushOut });
      }

      setMirrorValue(entry.slotMirror, mapping.slotName, mapping.value);
      if (mapping.slotType === 'text' && typeof mapping.value === 'string') {
        // P2-1: sync width + contentId + record.slotText after L2 so SoA, slotMirror, and DOM never drift.
        const explicitW = l1Result && typeof l1Result.nextWidth === 'number' && options.syncL2TextWidth !== false
          ? l1Result.nextWidth
          : undefined;
        syncTextSoAAfterWrite(entry, mapping.slotName, mapping.value, explicitW);
      }
      entry.currentTier = 2;
      entry.lastReason = l2Reason;
      stats.l2Writes += 1;
      markDirtySlot(entry, mapping.slotName);
      notifyIrAppliedToAdapter(entry, write, mapping, 2, l2Out || l1Result);
      emitTrace('l2-write', { componentKey: entry.componentKey, slotName: mapping.slotName, reason: l2Reason });

      return {
        tier: 2,
        mode: entry.mode,
        engaged: true,
        pinned: false,
        pinnedL3: false,
        reason: l2Reason,
        l2Reason: 'l2-applied',
        slotName: mapping.slotName,
        value: mapping.value,
        changed: true,
        l1Result,
        l2Result: l2Out,
        l2FlushResult: flushOut,
        result: l2Out,
      };
    } catch (err) {
      stats.caughtErrors += 1;
      const code = entry.fallbackEnabled === false
        ? FALLBACK_REASON_CODES.BRIDGE_REJECT
        : normalizeReasonCode(safeReasonCodeOf(err), FALLBACK_REASON_CODES.OTHER);
      return handleL3Fallback(entry, write, code, `l2-error:${safeErrorMessage(err)}`, { l1Result });
    }
  }

  // Commit acknowledgement contract:
  // A callback result confirms DOM commit ONLY when:
  //   - true, OR
  //   - plain object with applied === true (and neither domUpdated === false nor ok === false / fallback === true), OR
  //   - plain object with domUpdated === true (and ok !== false).
  function isCommitConfirmed(value) {
    if (value === true) return true;
    if (!value || typeof value !== 'object') return false;
    if (value.ok === false || value.fallback === true || value.domUpdated === false) return false;
    return value.applied === true || value.domUpdated === true;
  }

  function runReconcileNativeFallback(entry, write, decision, reasonCode, reason, extra = {}) {
    stats.reconcileFallbackCount += 1;
    stats.reconcileStats.nativeFallback += 1;
    // Reuse handleL3Fallback for single-count L3 circuit bookkeeping + native write, but override action metadata
    // and tag nativeFallback explicitly. Note: circuit counts a reconcile native fallback as an L3 fallback event
    // so repeated reconcile projection failures still trip the 1s >5 breaker (fail-safe).
    const out = handleL3Fallback(entry, write, reasonCode, reason, {
      action: decision ? decision.action : 'fallback',
      decision,
      reconcileNativeFallback: true,
      fallbackUsed: true,
      ...extra,
    });
    out.tier = 3;
    out.nativeFallback = true;
    out.fallbackUsed = true;
    out.action = decision ? decision.action : out.action;
    // Native innerHTML write replaced host children outside IR slot tracking -> baseline unknown for slot patching.
    entry.reconcileBaselineValid = false;
    emitTrace('reconcile-native-fallback', { componentKey: entry.componentKey, reason });
    return out;
  }

  function handleReconcileInnerHTML(entry, write) {
    const html = htmlOfWrite(write);
    const baselineValid = entry.reconcileBaselineValid !== false && typeof entry.lastHtml === 'string';
    const oldHtml = baselineValid ? entry.lastHtml : undefined;
    const component = entry.component;
    stats.reconcileStats.attempted += 1;

    let decision;
    try {
      decision = classifyFragmentFn({
        templateId: entry.templateId,
        fragmentSlotName: component.fragmentSlotName || entry.componentKey,
        oldHtml,
        newHtml: html,
        knownTemplates: component.knownTemplates || options.knownTemplates || [component.templateId].filter(Boolean),
        ...(planReconcileFn ? { planReconcile: planReconcileFn } : {}),
      }, options.reconcileBridgeOptions || {});
    } catch (err) {
      stats.caughtErrors += 1;
      stats.reconcileStats.reconcileError += 1;
      return runReconcileNativeFallback(
        entry,
        write,
        null,
        FALLBACK_REASON_CODES.BRIDGE_REJECT,
        `reconcile-error:${safeErrorMessage(err)}`,
      );
    }

    if (!decision || decision.action === 'fallback-l3') {
      stats.reconcileStats.l3Rejected += 1;
      return runReconcileNativeFallback(
        entry,
        write,
        decision,
        decision && decision.reasonCode !== undefined ? decision.reasonCode : FALLBACK_REASON_CODES.BRIDGE_REJECT,
        `reconcile-l3:${(decision && decision.reason) || 'rejected'}`,
      );
    }

    if (decision.action === 'noop') {
      // No DOM change needed; lastHtml already equals current DOM (or advances if HTML only differs by ignored formatting,
      // classifyFragmentUpdate guarantees sameHtml for noop so lastHtml is identical).
      entry.lastHtml = html;
      stats.reconcileStats.noopSkipped += 1;
      stats.l1Writes += 1;
      entry.currentTier = 1;
      emitTrace('reconcile-noop', { componentKey: entry.componentKey, action: 'noop' });
      return {
        tier: 1,
        mode: 'reconcile',
        action: 'noop',
        engaged: true,
        pinned: false,
        nativeFallback: false,
        reason: decision.reason || 'same-html',
        decision,
      };
    }

    // For patch-slots / keyed-reconcile: ONLY report IR tier 1 when a dedicated commit callback explicitly confirms DOM commit.
    // Contract:
    //   1) entry.onReconcileCommit / options.onReconcileCommit(ctx, decision, write)
    //      -> returns true or { applied: true } / { domUpdated: true }.
    //   2) For action === 'patch-slots' only: entry.applySlotUpdates / options.applySlotUpdates / adapter.applySlotUpdates
    //      -> called as applySlotUpdates(entry.host, enrichedSlotUpdates, reconcileCtx) and must return true / { applied: true }.
    //         enrichedSlotUpdates items carry { slotName, slotIndex, kind, value, attrName?, prop?, text?, selector?, target, path?, expr? }.
    //         Never called with slotName: null or value: wholeHtmlString.
    //   3) adapter.onReconcileUpdate — legacy commit callback: result MUST be explicitly truthy-confirmed (true or {applied:true});
    //      undefined return is treated as UNCONFIRMED so we fall back to native write rather than risk dropping DOM updates.
    //
    // Any thrown error, false/{applied:false} return, or absent committer => safe fallback to adapter.writeNative(host, write)
    // (full innerHTML write), returning tier:3 + nativeFallback:true and counting nativeFallback (NOT pure IR tier 1).
    let commitOut;
    let committedVia = null;
    try {
      const commitCtx = {
        ...buildSlotContext(entry),
        decision,
        write,
        oldHtml,
        newHtml: html,
        action: decision.action,
        slotUpdates: Array.isArray(decision.slotUpdates) ? decision.slotUpdates : [],
        ops: decision.ops,
      };

      const commitFn = entry.onReconcileCommit || options.onReconcileCommit;
      if (typeof commitFn === 'function') {
        commitOut = commitFn(commitCtx, decision, write);
        committedVia = 'onReconcileCommit';
      }
      // Fall through to dedicated applySlotUpdates for patch-slots whenever onReconcileCommit did not confirm DOM commit.
      if (!isCommitConfirmed(commitOut) && decision.action === 'patch-slots') {
        const slotApplyFn = entry.applySlotUpdates
          || options.applySlotUpdates
          || (typeof adapter.applySlotUpdates === 'function' ? adapter.applySlotUpdates : null);
        if (typeof slotApplyFn === 'function') {
          const enriched = (decision.slotUpdates || []).map((u) => ({
            slotName: u.slotName !== undefined ? u.slotName : u.name,
            slotIndex: u.slotIndex,
            kind: u.kind,
            value: u.value,
            text: u.kind === 'text' ? (u.value == null ? '' : String(u.value)) : undefined,
            attrName: u.attrName,
            prop: u.prop || (u.kind === 'style' ? u.name : undefined),
            expr: u.expr,
          }));
          commitOut = slotApplyFn(entry.host, enriched, commitCtx);
          committedVia = 'applySlotUpdates';
        }
      }

      // Only consult adapter.onReconcileUpdate when it returns a confirmation (never leave DOM silently unapplied).
      if (!isCommitConfirmed(commitOut) && typeof adapter.onReconcileUpdate === 'function') {
        commitOut = adapter.onReconcileUpdate(entry.host, decision, write, commitCtx);
        committedVia = 'onReconcileUpdate';
      }

      if (!isCommitConfirmed(commitOut)) {
        return runReconcileNativeFallback(
          entry,
          write,
          decision,
          FALLBACK_REASON_CODES.BRIDGE_REJECT,
          committedVia ? 'reconcile-commit-unconfirmed' : 'reconcile-no-dom-committer',
          { commitResult: commitOut, committedVia },
        );
      }
    } catch (err) {
      stats.caughtErrors += 1;
      stats.reconcileStats.reconcileError += 1;
      return runReconcileNativeFallback(
        entry,
        write,
        decision,
        FALLBACK_REASON_CODES.BRIDGE_REJECT,
        `reconcile-error:${safeErrorMessage(err)}`,
        { committedVia },
      );
    }

    // Commit confirmed -> ONLY NOW advance lastHtml baseline and mark reconcile DOM skeleton as IR-tracked.
    entry.lastHtml = html;
    entry.reconcileBaselineValid = true;
    if (decision.action === 'patch-slots') stats.reconcileStats.patchSlotsApplied += 1;
    else if (decision.action === 'keyed-reconcile') stats.reconcileStats.keyedReconcileApplied += 1;

    if (Array.isArray(decision.slotUpdates)) {
      for (const update of decision.slotUpdates) {
        const name = update.slotName !== undefined ? update.slotName : update.name;
        setMirrorValue(entry.slotMirror, String(name), update.value);
        markDirtySlot(entry, String(name));
      }
    }
    entry.currentTier = 1;
    stats.l1Writes += 1;
    emitTrace('reconcile-write', { componentKey: entry.componentKey, action: decision.action, committedVia });

    return {
      tier: 1,
      mode: 'reconcile',
      action: decision.action,
      engaged: true,
      pinned: false,
      nativeFallback: false,
      reason: decision.action,
      committedVia,
      slotUpdates: decision.slotUpdates || [],
      ops: decision.ops,
      decision,
      commitResult: commitOut,
    };
  }

  function registerComponent(descriptor) {
    if (!isPlainObject(descriptor)) {
      throw new TypeError('registerComponent: descriptor must be a plain object');
    }
    const {
      gameId,
      host,
      config,
      templateDescriptor,
      initialSlotValues,
      handle,
    } = descriptor;
    const componentKey = descriptor.componentKey !== undefined
      ? descriptor.componentKey
      : (isObject(host) && typeof host.componentKey === 'string' ? host.componentKey : undefined);

    if (typeof componentKey !== 'string' || componentKey.length === 0) {
      throw new TypeError('registerComponent: componentKey (non-empty string) is required');
    }
    if (typeof gameId !== 'string' || gameId.length === 0) {
      throw new TypeError('registerComponent: gameId (non-empty string) is required');
    }
    if (byKey.has(componentKey)) {
      throw new Error(`registerComponent: componentKey '${componentKey}' is already registered`);
    }

    const resolved = resolveRegistrationConfig(config, gameId, componentKey, templateDescriptor, descriptor);
    const component = resolved.component || {
      templateId: (templateDescriptor && templateDescriptor.templateId) || (typeof templateDescriptor === 'string' ? templateDescriptor : 'unlisted'),
      slots: [],
      mode: 'off',
      l1Allowed: true,
      fallbackEnabled: true,
    };

    const hasTemplate = templateDescriptor !== undefined && templateDescriptor !== null
      && !(typeof templateDescriptor === 'string' && templateDescriptor.length === 0);
    const policyEngaged = resolved.enabled === true && (resolved.mode === 'ir' || resolved.mode === 'reconcile');
    const canEngage = policyEngaged && hasTemplate;

    const slotLookup = prepareSlotLookups(component);
    const entry = {
      componentKey,
      gameId,
      host,
      runtime: null,
      rawTemplateDescriptor: templateDescriptor,
      templateId: (templateDescriptor && typeof templateDescriptor === 'object' && templateDescriptor.templateId)
        ? templateDescriptor.templateId
        : (typeof templateDescriptor === 'string' ? templateDescriptor : component.templateId),
      normalizedTemplate: null,
      component,
      policyMode: resolved.mode,
      l1Allowed: component.l1Allowed !== false,
      fallbackEnabled: component.fallbackEnabled !== false,
      engagedPolicy: false,
      engaged: false,
      status: 'bypassed-native',
      mode: 'off',
      currentTier: 1,
      visible: descriptor.visible !== undefined ? Boolean(descriptor.visible) : true,
      offscreen: descriptor.visible === false,
      handle: null,
      providedHandle: handle !== undefined ? handle : null,
      providedHandleUsed: false,
      ownsHandle: false,
      handleMounted: false,
      runtimeHandleForTier: null,
      initialSlotValues: initialSlotValues ? copyMirror(initialSlotValues) : undefined,
      slotLookup,
      slotMirror: Object.create(null),
      reconcileBaselineValid: true,
      mirrorInitialized: false,
      lastConfigSignature: null,
      _inL3Handling: false,
      dirtySlots: new Set(),
      pinnedL3: false,
      pinnedAt: null,
      l3Timestamps: new Float64Array(L3_RING_SIZE).fill(NaN),
      l3RingPtr: 0,
      l3FallbackTotal: 0,
      lastReasonCode: 0,
      lastReason: 'init',
      nativeWriteCount: 0,
      l2InstanceId: descriptor.l2InstanceId || `optin:${componentKey}`,
      l2BridgeId: undefined,
      l2Attached: false,
      slotMapper: descriptor.slotMapper || null,
      irApplyFn: descriptor.irApplyFn || null,
      onL2SetText: descriptor.onL2SetText || null,
      onL2Delta: descriptor.onL2Delta || null,
      onReconcileCommit: descriptor.onReconcileCommit || null,
      applySlotUpdates: descriptor.applySlotUpdates || null,
      onL2DomWrite: descriptor.onL2DomWrite || null,
      requireIrForDomWrites: descriptor.requireIrForDomWrites === true,
      lastHtml: descriptor.initialHtml !== undefined
        ? String(descriptor.initialHtml)
        : (isPlainObject(templateDescriptor) && typeof templateDescriptor.html === 'string'
          ? templateDescriptor.html
          : (typeof templateDescriptor === 'string' && resolved.mode === 'reconcile' ? templateDescriptor : undefined)),
      circuitSlotId: nextCircuitId,
    };
    nextCircuitId += 1;

    if (canEngage && entry.visible) {
      // Wrap entire mount in rollback guard so any throw after partial mount never leaks M20 instances or byHost maps.
      try {
        const rt = getRuntime();
        entry.runtime = rt;
        if (resolved.mode === 'ir' || (resolved.mode === 'reconcile' && isIrRuntimeDescriptor(templateDescriptor))) {
          const tid = ensureTemplateRegistered(rt, templateDescriptor, component.templateId || (typeof templateDescriptor === 'string' ? templateDescriptor : null));
          entry.templateId = tid;
          if (rt.registry && typeof rt.registry.get === 'function' && typeof tid === 'string') {
            try {
              entry.normalizedTemplate = rt.registry.get(tid);
              const templateSlots = Array.from(entry.normalizedTemplate.slotMap ? entry.normalizedTemplate.slotMap.values() : []);
              const merged = entry.slotLookup.specs.slice();
              for (const ts of templateSlots) {
                if (!entry.slotLookup.byName.has(ts.name)) {
                  merged.push({ name: ts.name, type: ts.type });
                  entry.slotLookup.byName.set(ts.name, { name: ts.name, type: ts.type });
                }
              }
              entry.slotLookup.specs = merged;
            } catch {
              // keep config-provided slots
            }
          }
          mountHandleForEntry(entry);
          entry.runtimeHandleForTier = entry.handle && Number.isInteger(entry.handle.slotId) ? entry.handle : null;
          seedInitialSlots(entry);
          entry.mirrorInitialized = true;
        }

        entry.engagedPolicy = true;
        entry.engaged = true;
        entry.status = 'engaged';
        entry.mode = resolved.mode;
        stats.totalEngagedMounts += 1;
        emitTrace('engage', { componentKey, mode: entry.mode, gameId });
      } catch (err) {
        try { releaseEntryHandle(entry, 'register-rollback'); } catch { /* ignore */ }
        emitTrace('register-failed', { componentKey, message: safeErrorMessage(err) });
        throw err;
      }
    } else {
      entry.engagedPolicy = false;
      entry.engaged = false;
      entry.status = entry.visible ? 'bypassed-native' : 'offscreen';
      entry.mode = 'off';
      stats.totalBypassedRegistrations += 1;
      emitTrace('bypass', {
        componentKey,
        gameId,
        reason: !hasTemplate && policyEngaged ? 'missing-template-descriptor' : resolved.reason,
      });
    }

    entry.lastConfigSignature = componentKeyConfigSignature(entry, resolved, managerConfig);
    stats.totalRegistered += 1;
    byKey.set(componentKey, entry);
    if (host !== undefined && host !== null) byHost.set(host, entry);

    emitTrace('register', { componentKey, gameId, engaged: entry.engaged, mode: entry.mode });

    const registrationResult = {
      engaged: entry.engaged,
      mode: entry.mode,
    };
    const statusReason = entry.engaged
      ? resolved.reason
      : (!hasTemplate && policyEngaged ? 'missing-template-descriptor' : resolved.reason);
    const extras = {
      status: entry.status,
      componentKey,
      gameId,
      reason: statusReason,
      tier: entry.engaged ? 1 : 3,
      slotCount: entry.slotLookup.specs.length,
    };
    for (const key of Object.keys(extras)) {
      Object.defineProperty(registrationResult, key, { value: extras[key], enumerable: false, writable: false, configurable: true });
    }
    return registrationResult;
  }

  function applyDomWrite(componentKeyOrHost, write, callOptions) {
    // Ultimate outer guard: NEVER throw to caller (docs/05 §7.1: no pageerror from fallback paths).
    let hostForGuard = null;
    try {
      const entry = findEntry(componentKeyOrHost);
      hostForGuard = entry ? entry : componentKeyOrHost;
    } catch { hostForGuard = componentKeyOrHost; }

    try {
      return applyDomWriteInner(componentKeyOrHost, write, callOptions);
    } catch (fatalErr) {
      stats.fatalCaughtErrors += 1;
      const msg = safeErrorMessage(fatalErr);
      emitTrace('apply-dom-write-fatal-guard', { message: msg });
      if (!isPlainObject(write)) {
        return { tier: 3, fallback: true, nativeFallback: true, reason: 'invalid-write-descriptor', error: msg };
      }
      let nativeOut;
      try {
        const entry = findEntry(componentKeyOrHost);
        if (entry) recordNativeMirror(entry, write);
      } catch { /* ignore */ }
      nativeOut = tryWriteNativeSafely(hostForGuard, write, 'fatal-outer-guard');
      const out = {
        tier: 3,
        fallback: true,
        nativeFallback: true,
        reason: `fatal-guard:${msg}`,
        error: msg,
        routedTo: 'native',
        nativeResult: nativeOut && nativeOut.result,
      };
      if (nativeOut && !nativeOut.ok) {
        out.nativeWriteFailed = true;
        out.nativeError = nativeOut.errorMessage;
      }
      return out;
    }
  }

  function applyDomWriteInner(componentKeyOrHost, write, callOptions) {
    if (!isPlainObject(write)) {
      throw new TypeError('applyDomWrite: write must be a plain object');
    }
    const kind = write.kind || write.type;
    if (typeof kind !== 'string' || kind.length === 0) {
      throw new TypeError('applyDomWrite: write.kind is required');
    }

    // Per-invocation L3 fallback deduplicator: one DOM write call can trigger at most ONE L3 fallback
    // event and ONE native fallback write, even if inner fallback logic itself throws.
    let fallbackResult = null;
    const fallbackOnce = (entryArg, writeArg, code, reason, extra) => {
      if (fallbackResult) return fallbackResult;
      fallbackResult = handleL3FallbackInner(entryArg, writeArg, code, reason, extra);
      return fallbackResult;
    };
    const prevFallbackOnce = activeFallbackOnce;
    activeFallbackOnce = fallbackOnce;
    try {
      return runApplyDomWriteBody(componentKeyOrHost, write, callOptions);
    } finally {
      activeFallbackOnce = prevFallbackOnce;
    }
  }

  function runApplyDomWriteBody(componentKeyOrHost, write, callOptions) {
    const kind = write.kind || write.type;
    const entry = findEntry(componentKeyOrHost);
    if (!entry) {
      const host = componentKeyOrHost;
      const nativeOut = writeNativeToAdapter(host, write, 'unregistered-native');
      return {
        tier: 3,
        mode: 'off',
        status: 'unregistered-native',
        engaged: false,
        pinned: false,
        pinnedL3: false,
        routedTo: 'native',
        reason: 'unregistered-component',
        nativeResult: nativeOut,
      };
    }

    const opts = callOptions || null;
    if (opts && opts.config !== undefined) {
      applyConfigToEntry(entry, validateOptInConfig(opts.config, { allowedGames }));
    }

    if (isPinnedNow(entry)) {
      recordNativeMirror(entry, write);
      const nativeOut = tryWriteNativeSafely(entry, write, 'circuit-open-pinned');
      entry.currentTier = 3;
      emitTrace('pinned-native-write', { componentKey: entry.componentKey });
      const pinnedOut = {
        tier: 3,
        mode: entry.mode,
        status: entry.status,
        engaged: entry.engaged,
        pinned: true,
        pinnedL3: true,
        reason: 'circuit-open',
        reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN,
        routedTo: 'native',
        fallback: true,
        skippedIr: true,
        nativeResult: nativeOut.result,
      };
      if (!nativeOut.ok) {
        pinnedOut.nativeWriteFailed = true;
        pinnedOut.nativeError = nativeOut.errorMessage;
      }
      return pinnedOut;
    }

    if (!entry.engagedPolicy || entry.status !== 'engaged' || !entry.engaged || !STATE_MODES.has(entry.mode) || entry.mode === 'off') {
      recordNativeMirror(entry, write);
      const nativeOut = writeNativeToAdapter(entry, write, entry.offscreen ? 'offscreen-native' : 'bypassed-native');
      return {
        tier: 3,
        mode: entry.mode,
        status: entry.status,
        engaged: false,
        pinned: false,
        pinnedL3: false,
        routedTo: 'native',
        reason: entry.offscreen ? 'component-offscreen' : (entry.policyEngaged && !entry.visible ? 'offscreen' : 'bypassed-native'),
        nativeResult: nativeOut,
      };
    }


    if (kind === 'innerHTML') {
      if (entry.mode === 'reconcile') {
        // Route innerHTML errors inside handleReconcileInnerHTML through our per-call dedupe by wrapping handleL3Fallback calls:
        return handleReconcileInnerHTML(entry, write);
      }
      if (!entry.irApplyFn && !irApplyFnOption) {
        if (activeFallbackOnce) return activeFallbackOnce(entry, write, FALLBACK_REASON_CODES.BRIDGE_REJECT, 'innerhtml-requires-reconcile-or-bridge');
        return handleL3Fallback(entry, write, FALLBACK_REASON_CODES.BRIDGE_REJECT, 'innerhtml-requires-reconcile-or-bridge');
      }
    }

    try {
      if (kind === 'innerHTML' && (entry.irApplyFn || irApplyFnOption) && !write.slotName) {
        const mapping = { kind: 'slot', slotName: write.slotName || '__innerHTML__', slotType: 'innerHTML', method: 'applyInnerHTML', args: [htmlOfWrite(write)], value: htmlOfWrite(write), text: undefined };
        const custom = entry.irApplyFn || irApplyFnOption;
        stats.irApplyCalls += 1;
        const out = custom({ runtime: entry.runtime, handle: entry.handle, componentKey: entry.componentKey, slotName: mapping.slotName, slotType: 'innerHTML', method: mapping.method, args: mapping.args, value: mapping.value, write }, () => {
          throw new Error('innerHTML has no default runtime method');
        });
        if (isL3FailureResult(out)) {
          if (activeFallbackOnce) return activeFallbackOnce(entry, write, out && out.reasonCode !== undefined ? out.reasonCode : FALLBACK_REASON_CODES.BRIDGE_REJECT, 'ir-innerhtml-fallback', { irResult: out });
          return handleL3Fallback(entry, write, out && out.reasonCode !== undefined ? out.reasonCode : FALLBACK_REASON_CODES.BRIDGE_REJECT, 'ir-innerhtml-fallback', { irResult: out });
        }
        if (typeof adapter.onIrSlotUpdate === 'function') {
          adapter.onIrSlotUpdate(entry.host, { componentKey: entry.componentKey, gameId: entry.gameId, slotName: mapping.slotName, value: mapping.value, tier: 1, write, runtimeResult: out, slotValues: copyMirror(entry.slotMirror) });
          entry.lastHtml = htmlOfWrite(write);
        } else {
          writeNativeToAdapter(entry, write, 'ir-innerhtml-view-sync');
        }
        stats.l1Writes += 1;
        return { tier: 1, mode: entry.mode, engaged: true, pinned: false, reason: 'ok', runtimeResult: out };
      }

      const mapping = mapWriteToSlot(entry, write);
      if (mapping && mapping.kind === 'l3') {
        const code = mapping.reasonCode !== undefined ? mapping.reasonCode : FALLBACK_REASON_CODES.BRIDGE_REJECT;
        const reason = mapping.reason || `slot-mapper-l3:${kind}`;
        if (activeFallbackOnce) return activeFallbackOnce(entry, write, code, reason);
        return handleL3Fallback(entry, write, code, reason);
      }
      if (!mapping) {
        const nonIrDomKind = kind === 'scroll' || kind === 'class' || kind === 'attr' || kind === 'style';
        if (nonIrDomKind && !write.requireIr && entry.requireIrForDomWrites !== true) {
          recordNativeMirror(entry, write);
          markDirtySlot(entry, write.slotName || `dom:${kind}:${write.attrName || write.prop || write.property || 'value'}`);
          const onL2Dom = entry.onL2DomWrite || options.onL2DomWrite;
          if (typeof onL2Dom === 'function') {
            const l2Out = onL2Dom(entry.host, write, buildSlotContext(entry));
            if (isL3FailureResult(l2Out)) {
              if (activeFallbackOnce) return activeFallbackOnce(entry, write, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL, `dom-write-l2-failed:${kind}`);
              return handleL3Fallback(entry, write, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL, `dom-write-l2-failed:${kind}`);
            }
          }
          const nativeOut = writeNativeToAdapter(entry, write, 'non-ir-dom-passthrough');
          return {
            tier: 2,
            mode: entry.mode,
            engaged: true,
            pinned: false,
            pinnedL3: false,
            reason: `dom-passthrough:${kind}`,
            routedTo: 'native-dom',
            fallback: false,
            l3Fallback: false,
            nativeResult: nativeOut,
          };
        }
        if (activeFallbackOnce) return activeFallbackOnce(entry, write, FALLBACK_REASON_CODES.BRIDGE_REJECT, `unsupported-write-kind:${kind}`);
        return handleL3Fallback(entry, write, FALLBACK_REASON_CODES.BRIDGE_REJECT, `unsupported-write-kind:${kind}`);
      }

      return attemptIrWrite(entry, write, mapping);
    } catch (err) {
      stats.caughtErrors += 1;
      const code = normalizeReasonCode(safeReasonCodeOf(err), FALLBACK_REASON_CODES.OTHER);
      if (activeFallbackOnce) {
        return activeFallbackOnce(entry, write, code, `ir-apply-error:${safeErrorMessage(err)}`);
      }
      return handleL3Fallback(entry, write, code, `ir-apply-error:${safeErrorMessage(err)}`);
    }
  }

  function setComponentVisible(componentKey, visible) {
    const entry = findEntry(componentKey);
    if (!entry) {
      // Never throw to caller from lifecycle notification.
      emitTrace('visibility-unknown-component', { componentKey: safeStringKey(componentKey), visible: Boolean(visible) });
      return { componentKey: safeStringKey(componentKey), visible: Boolean(visible), pinnedL3: false, unpinned: false, released: false, remounted: false, status: 'unknown-component', mode: 'off' };
    }
    const nextVisible = Boolean(visible);

    if (!nextVisible) {
      const unpinned = clearEntryPin(entry, 'offscreen');
      const released = releaseEntryHandle(entry, 'offscreen');
      entry.visible = false;
      entry.offscreen = true;
      entry.status = 'offscreen';
      entry.engaged = false;
      if (typeof adapter.setVisible === 'function') {
        try { adapter.setVisible(entry.host, false); } catch { /* ignore */ }
      } else if (typeof adapter.onVisibilityChange === 'function') {
        try { adapter.onVisibilityChange(entry.host, false); } catch { /* ignore */ }
      }
      emitTrace('offscreen', { componentKey: entry.componentKey, unpinned, released });
      return {
        componentKey: entry.componentKey,
        visible: false,
        pinnedL3: false,
        unpinned,
        released,
        remounted: false,
        status: entry.status,
        mode: entry.mode,
      };
    }

    // Idempotent when component was never offscreen: only clear pin when actually returning from offscreen.
    const wasOffscreen = Boolean(!entry.visible || entry.offscreen);
    const unpinned = wasOffscreen ? clearEntryPin(entry, 'onscreen') : false;
    entry.visible = true;
    entry.offscreen = false;

    if (entry.engagedPolicy && entry.policyMode !== 'off') {
      entry.status = 'engaged';
      entry.engaged = true;
      entry.mode = entry.policyMode;
      // Never reset tier or touch pin/ring timestamps on an already-visible component.
      if (wasOffscreen || entry.pinnedL3) {
        entry.currentTier = entry.pinnedL3 ? 3 : 1;
      }
      if (wasOffscreen && !entry.pinnedL3) entry.currentTier = 1;
      let remounted = false;
      if (entry.rawTemplateDescriptor !== undefined && entry.rawTemplateDescriptor !== null) {
        const rt = getRuntime();
        entry.runtime = rt;
        if (entry.mode === 'ir' || (entry.mode === 'reconcile' && isIrRuntimeDescriptor(entry.rawTemplateDescriptor))) {
          if (!entry.handle) {
            // P2-1: preserve existing slotMirror! mountHandleForEntry uses buildFieldPresetFromMirror when mirrorInitialized.
            mountHandleForEntry(entry);
            entry.runtimeHandleForTier = entry.handle && Number.isInteger(entry.handle.slotId) ? entry.handle : null;
            remounted = true;
            stats.totalEngagedMounts += 1;
            replayMirrorToRuntime(entry);
          }
        }
      }
      if (typeof adapter.setVisible === 'function') {
        try { adapter.setVisible(entry.host, true); } catch { /* ignore */ }
      } else if (typeof adapter.onVisibilityChange === 'function') {
        try { adapter.onVisibilityChange(entry.host, true); } catch { /* ignore */ }
      }
      emitTrace('visible', { componentKey: entry.componentKey, remounted, unpinned });
      return {
        componentKey: entry.componentKey,
        visible: true,
        pinnedL3: Boolean(entry.pinnedL3),
        unpinned,
        released: false,
        remounted: remounted || wasOffscreen,
        status: entry.status,
        mode: entry.mode,
      };
    }

    entry.status = 'bypassed-native';
    entry.engaged = false;
    entry.mode = 'off';
    if (typeof adapter.setVisible === 'function') {
      try { adapter.setVisible(entry.host, true); } catch { /* ignore */ }
    }
    return {
      componentKey: entry.componentKey,
      visible: true,
      pinnedL3: false,
      unpinned,
      released: false,
      remounted: false,
      status: entry.status,
      mode: entry.mode,
    };
  }

  function buildFieldPresetFromMirror(entry, rt) {
    const mirror = entry.slotMirror || {};
    if (!entry.normalizedTemplate && rt && rt.registry && typeof rt.registry.get === 'function') {
      try { entry.normalizedTemplate = rt.registry.get(entry.templateId); } catch { entry.normalizedTemplate = null; }
    }
    const tpl = entry.normalizedTemplate;
    if (!tpl || !tpl.slotMap) return undefined;
    const out = {};
    for (const key of Object.keys(mirror)) {
      const slot = tpl.slotMap.get(key);
      if (!slot) continue;
      const val = mirror[key];
      if (slot.type === 'text' && typeof val === 'string' && slot.fieldName) {
        if (typeof rt.advanceProvider === 'function') {
          try {
            const measured = rt.advanceProvider(val, { templateId: tpl.templateId, slotName: slot.name, slot });
            const w = typeof measured === 'number' ? measured : (measured && measured.width);
            if (typeof w === 'number' && Number.isFinite(w)) out[slot.fieldName] = w;
          } catch { /* ignore */ }
        }
      } else if (slot.type === 'progress' && typeof val === 'number' && slot.fieldName) {
        out[slot.fieldName] = val;
      } else if (slot.type === 'state' && Number.isInteger(val) && slot.fieldName) {
        out[slot.fieldName] = val;
      } else if (slot.type === 'visibility' && slot.fieldName === 'visibleFlag') {
        out.visibleFlag = val === true || val === 1 ? 1 : 0;
      }
    }
    return out;
  }

  function seedInitialSlots(entry) {
    // P2-1: only seed from initialSlotValues on the FIRST mount. Remounts keep slotMirror and use replayMirrorToRuntime.
    if (entry.mirrorInitialized) return;
    entry.mirrorInitialized = true;
    const init = entry.initialSlotValues;
    if (!init || !entry.handle || !entry.runtime) return;
    const rt = entry.runtime;
    for (const key of Object.keys(init)) {
      const value = init[key];
      const spec = entry.slotLookup.byName.get(key);
      const slotType = (spec && spec.type) || slotTypeOf(entry, key);
      if (!slotType) continue;
      try {
        if (slotType === 'text' && typeof value === 'string') {
          setMirrorValue(entry.slotMirror, key, value);
          syncTextSoAAfterWrite(entry, key, value);
        } else if (slotType === 'progress' && typeof value === 'number') {
          setMirrorValue(entry.slotMirror, key, Math.fround(value));
          writeScalarMirrorField(entry, key, Math.fround(value));
        } else if (slotType === 'visibility') {
          const vis = typeof value === 'boolean' ? value : value === 1;
          setMirrorValue(entry.slotMirror, key, vis);
          writeScalarMirrorField(entry, key, vis);
        } else if (slotType === 'state' && Number.isInteger(value) && value >= 0) {
          setMirrorValue(entry.slotMirror, key, value);
          writeScalarMirrorField(entry, key, value);
        }
      } catch {
        // invalid initial slot values are ignored during mount
      }
    }
    void rt;
  }

  function writeScalarMirrorField(entry, slotName, value) {
    const rt = entry.runtime;
    const handle = entry.handle;
    if (!rt || !handle) return;
    let fieldName = slotName;
    if (rt.registry && typeof rt.registry.get === 'function') {
      try {
        const tpl = rt.registry.get(entry.templateId);
        const slot = tpl.slotMap.get(slotName);
        if (slot && slot.fieldName) fieldName = slot.fieldName;
        else if (slot && slot.type === 'visibility') fieldName = 'visibleFlag';
      } catch { /* use slotName as fieldName */ }
    }
    if (typeof rt.writeField === 'function') {
      try {
        rt.writeField(handle, fieldName, typeof value === 'boolean' ? (value ? 1 : 0) : value);
        return;
      } catch { /* fallback below */ }
    }
    const methodByType = { progress: 'updateProgressSlot', visibility: 'updateVisibilitySlot', state: 'updateStateSlot' };
    const slotType = slotTypeOf(entry, slotName);
    const method = methodByType[slotType];
    if (method && typeof rt[method] === 'function') {
      try { rt[method](handle, slotName, value); } catch { /* ignore */ }
    }
  }

  function replayMirrorToRuntime(entry) {
    // Direct SoA mirror replay: writes width + contentId for text (bypassing width-admission updateTextSlot)
    // so a fresh instance's SoA and slotMirror/DOM are always consistent.
    const rt = entry.runtime;
    const handle = entry.handle;
    if (!rt || !handle) return;
    for (const key of Object.keys(entry.slotMirror)) {
      const value = entry.slotMirror[key];
      const slotType = slotTypeOf(entry, key);
      try {
        if (slotType === 'text' && typeof value === 'string') {
          syncTextSoAAfterWrite(entry, key, value);
        } else if (slotType === 'progress' || slotType === 'visibility' || slotType === 'state') {
          writeScalarMirrorField(entry, key, value);
        }
      } catch {
        // best-effort mirror replay on remount; live writes continue
      }
    }
  }

  function componentKeyConfigSignature(entry, resolved, nextManagerConfig) {
    const masterOn = nextManagerConfig.enabled === true;
    const gameOn = Array.isArray(nextManagerConfig.enabledGames) && nextManagerConfig.enabledGames.includes(entry.gameId);
    const effectiveMode = masterOn && gameOn && resolved.enabled ? resolved.mode : 'off';
    const comp = resolved.component || {};
    const slotKeys = (Array.isArray(comp.slots) ? comp.slots : [])
      .map((s) => [s.name, s.type || '', s.domKind || '', s.attrName || '', s.prop || s.property || '', s.selector || ''].join(':'))
      .sort();
    // NOTE: budget, or other components' configs, are intentionally NOT part of this signature.
    return JSON.stringify({
      effectiveMode,
      templateId: (entry.rawTemplateDescriptor && entry.rawTemplateDescriptor.templateId) || comp.templateId || null,
      l1Allowed: comp.l1Allowed !== false,
      fallbackEnabled: comp.fallbackEnabled !== false,
      slots: slotKeys,
    });
  }

  function applyConfigToEntry(entry, nextManagerConfig) {
    const resolved = resolveComponentOptIn(nextManagerConfig, entry.gameId, entry.componentKey, { allowedGames });
    const nextSig = componentKeyConfigSignature(entry, resolved, nextManagerConfig);

    // P1-3: identical / irrelevant component config change (including budget-only or another component's change):
    // do NOT touch pinnedL3, l3Timestamps, handle, tier, or external circuitCoordinator at all.
    if (nextSig === entry.lastConfigSignature) {
      return {
        componentKey: entry.componentKey,
        engaged: entry.engaged,
        mode: entry.mode,
        status: entry.status,
        pinnedL3: entry.pinnedL3,
        unchanged: true,
        reason: 'config-unchanged',
      };
    }

    const prevSignature = entry.lastConfigSignature ? safeJsonParse(entry.lastConfigSignature) : null;
    entry.lastConfigSignature = nextSig;
    const nextPolicyEngaged = resolved.enabled === true && (resolved.mode === 'ir' || resolved.mode === 'reconcile');
    const hasTemplate = entry.rawTemplateDescriptor !== undefined && entry.rawTemplateDescriptor !== null;

    // P1-3: Pin is NEVER cleared by setConfig on a still-visible component. Only offscreen / unregister / explicit resetCircuit clears it.
    // Coordinator windows are also never cleared by setConfig on visible components.
    if (!nextPolicyEngaged) {
      releaseEntryHandle(entry, 'config-off');
      entry.engagedPolicy = false;
      entry.engaged = false;
      entry.status = entry.visible ? 'bypassed-native' : 'offscreen';
      entry.mode = 'off';
      entry.policyMode = resolved.mode;
      if (!entry.visible) clearEntryPin(entry, 'config-off-while-offscreen');
      emitTrace('config-bypass', { componentKey: entry.componentKey, reason: resolved.reason });
      return {
        componentKey: entry.componentKey,
        engaged: false,
        mode: 'off',
        status: entry.status,
        pinnedL3: entry.pinnedL3,
        unchanged: false,
        reason: resolved.reason,
      };
    }

    entry.component = resolved.component;
    entry.slotLookup = prepareSlotLookups(resolved.component);
    entry.policyMode = resolved.mode;
    entry.l1Allowed = resolved.component.l1Allowed !== false;
    entry.fallbackEnabled = resolved.component.fallbackEnabled !== false;
    entry.engagedPolicy = true;

    if (!entry.visible || !hasTemplate) {
      releaseEntryHandle(entry, 'config-offscreen-or-missing-template');
      entry.engaged = false;
      entry.status = entry.visible ? 'bypassed-native' : 'offscreen';
      if (entry.visible) entry.mode = 'off';
      return {
        componentKey: entry.componentKey,
        engaged: false,
        mode: entry.mode,
        status: entry.status,
        pinnedL3: entry.pinnedL3,
        unchanged: false,
        reason: hasTemplate ? 'component-offscreen' : 'missing-template-descriptor',
      };
    }

    const rt = getRuntime();
    entry.runtime = rt;
    const wantsRuntimeHandle = resolved.mode === 'ir' || (resolved.mode === 'reconcile' && isIrRuntimeDescriptor(entry.rawTemplateDescriptor));

    if (wantsRuntimeHandle) {
      const tid = ensureTemplateRegistered(rt, entry.rawTemplateDescriptor, resolved.component.templateId);
      entry.templateId = tid;
      try { entry.normalizedTemplate = rt.registry.get(tid); } catch { entry.normalizedTemplate = null; }
      const handleIsLive = Boolean(entry.handle && entry.handleMounted && entry.handle.templateId === tid);
      const prevMode = prevSignature ? prevSignature.effectiveMode : entry.mode;
      // Only remount handle if handle is missing/dead or policy mode switch requires an IR handle (e.g. off/reconcile -> ir).
      // Even when remounting, never touch pin or clear ring timestamps!
      if (!handleIsLive || (prevMode !== resolved.mode && entry.mode === 'off')) {
        if (entry.handle) releaseEntryHandle(entry, 'config-template-mode-switch');
        mountHandleForEntry(entry);
        stats.totalEngagedMounts += 1;
        replayMirrorToRuntime(entry);
      }
      entry.runtimeHandleForTier = entry.handle && Number.isInteger(entry.handle.slotId) ? entry.handle : null;
    } else {
      releaseEntryHandle(entry, 'reconcile-no-ir-handle');
    }

    entry.engaged = true;
    entry.status = 'engaged';
    entry.mode = resolved.mode;
    if (entry.pinnedL3) {
      // Still pinned on foreground: remain on tier 3 L3 native routing.
      entry.currentTier = 3;
    } else {
      entry.currentTier = 1;
    }
    emitTrace('config-engage', { componentKey: entry.componentKey, mode: entry.mode, stillPinned: entry.pinnedL3 });
    return {
      componentKey: entry.componentKey,
      engaged: true,
      mode: entry.mode,
      status: entry.status,
      pinnedL3: entry.pinnedL3,
      unchanged: false,
      reason: resolved.reason,
    };
  }

  function safeJsonParse(str) {
    try { return JSON.parse(str); } catch { return null; }
  }

  function setConfig(nextConfig) {
    const validated = validateOptInConfig(nextConfig, { allowedGames });
    managerConfig = validated;
    const results = [];
    for (const entry of byKey.values()) {
      results.push(applyConfigToEntry(entry, validated));
    }
    return {
      config: managerConfig,
      results,
      engagedCount: getEngagedCount(),
      bypassedCount: getBypassedCount(),
    };
  }

  // Explicit manual circuit reset API. setConfig NEVER calls this; only offscreen/unregister or direct caller invocation.
  function resetCircuit(componentKeyOrHost) {
    const entry = findEntry(componentKeyOrHost);
    if (!entry) return { found: false, componentKey: safeStringKey(componentKeyOrHost), pinnedL3: false, unpinned: false };
    const unpinned = clearEntryPin(entry, 'manual-reset');
    if (!entry.pinnedL3) entry.currentTier = 1;
    return {
      found: true,
      componentKey: entry.componentKey,
      pinnedL3: false,
      unpinned,
    };
  }

  function unregisterComponent(componentKeyOrHost) {
    const entry = findEntry(componentKeyOrHost);
    if (!entry) return false;
    clearEntryPin(entry, 'unregister');
    releaseEntryHandle(entry, 'unregister');
    if (entry.componentKey && byKey.get(entry.componentKey) === entry) byKey.delete(entry.componentKey);
    if (entry.host !== undefined && entry.host !== null && byHost.get(entry.host) === entry) byHost.delete(entry.host);
    entry.engaged = false;
    entry.engagedPolicy = false;
    entry.status = 'unregistered';
    entry.mode = 'off';
    stats.totalUnregistered += 1;
    emitTrace('unregister', { componentKey: entry.componentKey, gameId: entry.gameId });
    return true;
  }

  function getEngagedCount() {
    let count = 0;
    for (const entry of byKey.values()) {
      if (entry.status === 'engaged' && entry.engaged) count += 1;
    }
    return count;
  }

  function getBypassedCount() {
    let count = 0;
    for (const entry of byKey.values()) {
      if (entry.status === 'bypassed-native') count += 1;
    }
    return count;
  }

  function probeDirtySlots(componentKeyOrHost) {
    const entry = findEntry(componentKeyOrHost);
    if (!entry) return { dirtyCount: 0, slots: [], scanned: 0 };
    // O(|Δ|) bounded pass over deduplicated dirty slot IDs only — never touches template/DOM tree nodes.
    const dirtyList = Array.from(entry.dirtySlots);
    const count = dirtyList.length;
    const out = new Array(count);
    for (let i = 0; i < count; i += 1) {
      const slotName = dirtyList[i];
      out[i] = { slotName, value: entry.slotMirror[slotName] };
    }
    stats.dirtySlotProbes += count;
    if (count > stats.maxDirtyProbeSize) stats.maxDirtyProbeSize = count;
    entry.dirtySlots.clear();
    return { dirtyCount: count, slots: out, scanned: count };
  }

  function getComponentState(componentKeyOrHost) {
    const entry = findEntry(componentKeyOrHost);
    if (!entry) return null;
    return {
      componentKey: entry.componentKey,
      gameId: entry.gameId,
      engaged: entry.engaged,
      engagedPolicy: entry.engagedPolicy,
      mode: entry.mode,
      status: entry.status,
      currentTier: entry.currentTier,
      pinnedL3: entry.pinnedL3,
      visible: entry.visible,
      handle: entry.handle,
      slotValues: copyMirror(entry.slotMirror),
      dirtySlotCount: entry.dirtySlots.size,
      l3FallbackTotal: entry.l3FallbackTotal,
      nativeWriteCount: entry.nativeWriteCount,
      lastReason: entry.lastReason,
      lastReasonCode: entry.lastReasonCode,
      lastHtml: entry.lastHtml,
      lastConfigSignature: entry.lastConfigSignature,
    };
  }

  function getStats() {
    const engagedCount = getEngagedCount();
    const bypassedCount = getBypassedCount();
    let offscreenCount = 0;
    let pinnedComponents = 0;
    for (const entry of byKey.values()) {
      if (entry.status === 'offscreen') offscreenCount += 1;
      if (entry.pinnedL3) pinnedComponents += 1;
    }
    let runtimeTierCounts = null;
    if (cachedRuntime && cachedRuntime.metrics && typeof cachedRuntime.metrics.snapshot === 'function') {
      runtimeTierCounts = cachedRuntime.metrics.snapshot().tierCounts;
    }
    return {
      engagedCount,
      bypassedCount,
      offscreenCount,
      registeredCount: byKey.size,
      pinnedComponents,
      pinnedL3Count: pinnedComponents,
      engagedMountsTotal: stats.totalEngagedMounts,
      totalRegistered: stats.totalRegistered,
      totalUnregistered: stats.totalUnregistered,
      l1Writes: stats.l1Writes,
      l2Writes: stats.l2Writes,
      l3Fallbacks: stats.l3FallbackEvents,
      l3FallbackEvents: stats.l3FallbackEvents,
      l3FallbackEventsTotal: stats.l3FallbackEvents,
      nativeWrites: stats.nativeWrites,
      irApplyCalls: stats.irApplyCalls,
      l2ApplyCalls: stats.l2ApplyCalls,
      circuitOpened: stats.circuitOpened,
      circuitResets: stats.circuitResets,
      caughtErrors: stats.caughtErrors,
      telemetryErrors: stats.telemetryErrors,
      nativeWriteErrors: stats.nativeWriteErrors,
      fatalCaughtErrors: stats.fatalCaughtErrors,
      reconcileFallbackCount: stats.reconcileFallbackCount,
      reconcileStats: { ...stats.reconcileStats },
      dirtySlotProbes: stats.dirtySlotProbes,
      fullTreeScans: 0,
      kernelSteps: runtimeTierCounts ? runtimeTierCounts.kernelSteps : 0,
      measureTextCalls: runtimeTierCounts ? runtimeTierCounts.measureTextCalls : 0,
      tierCounts: runtimeTierCounts,
    };
  }

  function getConfig() {
    return managerConfig;
  }

  function dispose() {
    for (const key of Array.from(byKey.keys())) unregisterComponent(key);
  }

  function statsSnapshot() {
    return {
      ...stats,
      reconcileStats: { ...stats.reconcileStats },
    };
  }

  const manager = {
    registerComponent,
    applyDomWrite,
    setComponentVisible,
    unregisterComponent,
    setConfig,
    resetCircuit,
    getConfig,
    getComponentState,
    getStats,
    isPinned: (keyOrHost) => {
      const entry = findEntry(keyOrHost);
      return entry ? isPinnedNow(entry) : false;
    },
    isEngaged: (keyOrHost) => {
      const entry = findEntry(keyOrHost);
      return Boolean(entry && entry.engaged && entry.status === 'engaged');
    },
    getComponent: getComponentState,
    listComponents: () => Array.from(byKey.values()).map((entry) => ({
      componentKey: entry.componentKey,
      gameId: entry.gameId,
      engaged: entry.engaged,
      mode: entry.mode,
      status: entry.status,
      pinnedL3: entry.pinnedL3,
    })),
    probeDirtySlots,
    dispose,
    adapter,
    get runtime() {
      return cachedRuntime || (runtimeFactory || options.runtimeOptions ? getRuntime() : null);
    },
    get engagedCount() {
      return getEngagedCount();
    },
    get bypassedCount() {
      return getBypassedCount();
    },
    get config() {
      return managerConfig;
    },
    get stats() {
      return statsSnapshot();
    },
  };

  return manager;
}

export default createOptInManager;
