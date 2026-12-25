import { validateOptInConfig } from '../../src/opt-in/config.mjs';
import { createOptInManager } from '../../src/opt-in/manager.mjs';
import { adaptAir1TemplateForRuntime } from '../../src/runtime/air1-runtime-bridge.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';

export const RUNTIME_INTEGRATION_VERSION = 'opt-in-runtime-integration-v1';

export const RUNTIME_INTEGRATION_EVIDENCE_SCOPE = Object.freeze({
  kind: 'pure-node-plan-to-runtime-integration',
  pureNodeOnly: true,
  realGameChromeDualRun: false,
  browserVerified: false,
  hardGateEvaluated: false,
  hardGateClaim: 'none',
  statement: '本 harness 仅在纯 Node 中把 planner 静态计划喂给 src/opt-in manager 验证端到端状态与槽位分流，未在任何真游戏页面与 Chrome 原版同源码双跑，不代表 M2 P0 行为对拍、计时窗或 pageerror 硬门通过',
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function compareCodeUnit(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

function cloneRuntimeTemplate(template) {
  return {
    ...template,
    fields: Array.isArray(template.fields) ? template.fields.map((f) => ({ ...f })) : template.fields,
    slots: Array.isArray(template.slots) ? template.slots.map((s) => ({ ...s })) : template.slots,
  };
}

function isRuntimeTemplateDescriptor(value) {
  return isPlainObject(value)
    && typeof value.templateId === 'string'
    && Array.isArray(value.fields)
    && Array.isArray(value.slots);
}

function collectDescriptorItems(templateDescriptors) {
  const items = [];
  const visit = (value) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (isPlainObject(value)) {
      if (typeof value.templateId === 'string' || value.templateSourceId !== undefined || Array.isArray(value.slots)) {
        items.push(value);
        return;
      }
      for (const key of Object.keys(value).sort(compareCodeUnit)) visit(value[key]);
      return;
    }
    throw new TypeError('createPlanRuntimeSession: templateDescriptors must be a descriptor, an array of descriptors, or a gameId-to-descriptor-list map');
  };
  visit(templateDescriptors);
  return items;
}

function buildAdaptedTemplateIndex(templateDescriptors, plannedTemplateIds) {
  const byId = new Map();
  const adaptErrors = [];
  for (const item of collectDescriptorItems(templateDescriptors)) {
    try {
      const adapted = isRuntimeTemplateDescriptor(item)
        ? cloneRuntimeTemplate(item)
        : adaptAir1TemplateForRuntime(item);
      if (!adapted || typeof adapted.templateId !== 'string' || adapted.templateId === '') {
        throw new Error('adapted template has no templateId');
      }
      if (!byId.has(adapted.templateId)) byId.set(adapted.templateId, adapted);
    } catch (err) {
      const templateId = typeof item?.templateId === 'string' ? item.templateId : null;
      const templateSourceId = typeof item?.templateSourceId === 'string' ? item.templateSourceId : null;
      const wanted = templateId !== null && plannedTemplateIds.has(templateId);
      adaptErrors.push({
        templateId,
        templateSourceId,
        planned: wanted,
        message: err && err.message ? err.message : String(err),
      });
    }
  }
  return { byId, adaptErrors };
}

function resolveSessionGameId(plan, validated) {
  if (typeof validated.gameId === 'string' && validated.gameId !== '') return validated.gameId;
  if (Array.isArray(validated.enabledGames) && validated.enabledGames.length === 1) return validated.enabledGames[0];
  if (isPlainObject(plan.report) && typeof plan.report.gameId === 'string' && plan.report.gameId !== '') return plan.report.gameId;
  if (isPlainObject(plan.report) && Array.isArray(plan.report.resolution)) {
    for (const row of plan.report.resolution) {
      if (row && typeof row.gameId === 'string' && row.gameId !== '') return row.gameId;
    }
  }
  return null;
}

export function buildSlotWriteForSpec(spec, overrides = {}) {
  if (!isPlainObject(spec)) {
    throw new TypeError('buildSlotWriteForSpec: spec must be a plain object');
  }
  const slotName = typeof spec.name === 'string' && spec.name !== ''
    ? spec.name
    : (typeof spec.slotName === 'string' && spec.slotName !== '' ? spec.slotName : null);
  if (slotName === null) {
    throw new TypeError('buildSlotWriteForSpec: spec.name (non-empty string) is required');
  }
  const opts = isPlainObject(overrides) ? overrides : {};
  const type = spec.type !== undefined ? spec.type : opts.type;
  const stateMap = isPlainObject(spec.stateMap) ? spec.stateMap
    : (isPlainObject(spec.valueMap) ? spec.valueMap : null);
  const mapStateValue = (value) => {
    if (stateMap && typeof value === 'string' && Object.prototype.hasOwnProperty.call(stateMap, value)) {
      return stateMap[value];
    }
    return value;
  };

  switch (type) {
    case 'text': {
      const text = opts.text !== undefined ? opts.text : (opts.value !== undefined ? opts.value : 'Hello256');
      return { kind: 'text', slotName, text: text === null ? '' : String(text) };
    }
    case 'progress': {
      const value = opts.value !== undefined ? opts.value : (opts.progress !== undefined ? opts.progress : 0.5);
      return { kind: 'progress', slotName, value };
    }
    case 'visibility': {
      const rawVisible = opts.visible !== undefined ? opts.visible : (opts.value !== undefined ? opts.value : false);
      return { kind: 'visibility', slotName, visible: Boolean(rawVisible) };
    }
    case 'state': {
      let value;
      if (opts.value !== undefined) value = mapStateValue(opts.value);
      else if (opts.state !== undefined) value = mapStateValue(opts.state);
      else value = 1;
      return { kind: 'state', slotName, value };
    }
    default:
      throw new Error(`buildSlotWriteForSpec: unsupported slot type '${String(type)}' for slot '${slotName}' (image slots are planner-unmapped and have no runtime updater)`);
  }
}

export function createPlanRuntimeSession(plan, options = {}) {
  if (!isPlainObject(plan)) {
    throw new TypeError('createPlanRuntimeSession: plan must be an object with a config produced by the opt-in planner');
  }
  if (plan.config === undefined) {
    throw new TypeError('createPlanRuntimeSession: plan.config is required (planner output shape is { config, report })');
  }
  const opts = isPlainObject(options) ? options : {};
  const validated = validateOptInConfig(plan.config);

  const gameId = resolveSessionGameId(plan, validated);
  const componentKeys = Object.keys(validated.components).sort(compareCodeUnit);
  if (componentKeys.length > 0 && gameId === null) {
    throw new Error('createPlanRuntimeSession: cannot determine gameId from plan.config (expected a single-game plan)');
  }

  const plannedTemplateIds = new Set(componentKeys.map((key) => validated.components[key].templateId));
  const { byId: templateById, adaptErrors } = buildAdaptedTemplateIndex(
    opts.templateDescriptors !== undefined ? opts.templateDescriptors : opts.templates,
    plannedTemplateIds,
  );
  const missingTemplateIds = Array.from(plannedTemplateIds)
    .filter((templateId) => !templateById.has(templateId))
    .sort(compareCodeUnit);

  const clock = typeof opts.clock === 'function' ? opts.clock : () => 1000;
  const advanceProvider = typeof opts.advanceProvider === 'function'
    ? opts.advanceProvider
    : (text) => String(text).length * 8;
  const runtime = createRuntime({
    templates: Array.from(templateById.values()),
    clock,
    advanceProvider,
  });

  const nativeWrites = [];
  const irUpdates = [];
  const customAdapter = isPlainObject(opts.adapter) ? opts.adapter : {};
  const adapter = {
    writeNative: (host, write) => {
      nativeWrites.push({ host, write });
      if (typeof customAdapter.writeNative === 'function') return customAdapter.writeNative(host, write);
      return undefined;
    },
    onIrSlotUpdate: (host, payload) => {
      irUpdates.push({ host, payload });
      if (typeof customAdapter.onIrSlotUpdate === 'function') return customAdapter.onIrSlotUpdate(host, payload);
      return undefined;
    },
  };
  if (typeof customAdapter.applySlotUpdates === 'function') {
    adapter.applySlotUpdates = customAdapter.applySlotUpdates;
  }
  if (typeof customAdapter.onReconcileUpdate === 'function') {
    adapter.onReconcileUpdate = customAdapter.onReconcileUpdate;
  }

  const manager = createOptInManager({
    config: validated,
    runtime,
    clock,
    adapter,
    onL2SetText: typeof opts.onL2SetText === 'function'
      ? opts.onL2SetText
      : () => ({ tier: 2, status: 0, reason: 'l2-set-text' }),
    onL2Delta: typeof opts.onL2Delta === 'function'
      ? opts.onL2Delta
      : () => ({ tier: 2, status: 0, reason: 'l2-delta' }),
    ...(typeof opts.onReconcileCommit === 'function' ? { onReconcileCommit: opts.onReconcileCommit } : {}),
    ...(typeof opts.applySlotUpdates === 'function' ? { applySlotUpdates: opts.applySlotUpdates } : {}),
  });

  const registerWithoutTemplate = new Set(
    Array.isArray(opts.registerWithoutTemplateFor) ? opts.registerWithoutTemplateFor.map(String) : [],
  );
  const initialByComponent = isPlainObject(opts.initialSlotValuesByComponent) ? opts.initialSlotValuesByComponent : {};
  const registrations = [];
  for (const componentKey of componentKeys) {
    const entry = validated.components[componentKey];
    const templateDescriptor = templateById.get(entry.templateId);
    const hasTemplate = templateDescriptor !== undefined && !registerWithoutTemplate.has(componentKey);
    const host = { id: `plan-runtime:${componentKey}`, componentKey };
    const result = manager.registerComponent({
      gameId,
      componentKey,
      host,
      ...(hasTemplate ? { templateDescriptor } : {}),
      ...(isPlainObject(initialByComponent[componentKey]) ? { initialSlotValues: { ...initialByComponent[componentKey] } } : {}),
    });
    registrations.push({
      componentKey,
      gameId,
      templateId: entry.templateId,
      plannedMode: entry.mode,
      plannedL1Allowed: entry.l1Allowed !== false,
      engaged: result.engaged === true,
      mode: result.mode,
      hasTemplate,
      host,
    });
  }

  const session = {
    version: RUNTIME_INTEGRATION_VERSION,
    gameId,
    templateById,
    missingTemplateIds,
    adaptErrors,
    registrations,
    nativeWrites,
    irUpdates,
    manager,
    runtime,
    hostsByComponent: Object.fromEntries(registrations.map((r) => [r.componentKey, r.host])),
    getState(componentKey) {
      return manager.getComponentState(componentKey);
    },
    getStats() {
      return manager.getStats();
    },
    resetCircuit(componentKey) {
      return manager.resetCircuit(componentKey);
    },
    writeSlot(componentKey, spec, overrides = {}) {
      const write = buildSlotWriteForSpec(spec, overrides);
      return manager.applyDomWrite(componentKey, write);
    },
  };
  Object.defineProperty(session, 'config', {
    enumerable: true,
    get: () => manager.getConfig(),
  });
  return session;
}

export function runPlanSlotWrites(session, writes) {
  if (!session || typeof session !== 'object' || !session.manager || typeof session.manager.applyDomWrite !== 'function') {
    throw new TypeError('runPlanSlotWrites: session must be a plan runtime session');
  }
  if (!Array.isArray(writes)) {
    throw new TypeError('runPlanSlotWrites: writes must be an array');
  }
  const outcomes = [];
  for (const item of writes) {
    if (!isPlainObject(item) || typeof item.componentKey !== 'string' || item.componentKey === '') {
      throw new TypeError('runPlanSlotWrites: each write needs a componentKey and a spec');
    }
    const spec = isPlainObject(item.spec)
      ? item.spec
      : (typeof item.slotName === 'string'
        ? { name: item.slotName, type: item.type }
        : null);
    if (spec === null) {
      throw new TypeError('runPlanSlotWrites: each write needs a spec ({ name, type }) or slotName/type');
    }
    const overrides = {};
    if (isPlainObject(item.overrides)) Object.assign(overrides, item.overrides);
    if (isPlainObject(item.write)) Object.assign(overrides, item.write);
    for (const key of ['text', 'value', 'visible', 'state', 'progress']) {
      if (item[key] !== undefined && overrides[key] === undefined) overrides[key] = item[key];
    }
    const write = buildSlotWriteForSpec(spec, overrides);
    const result = session.manager.applyDomWrite(item.componentKey, write);
    outcomes.push({
      componentKey: item.componentKey,
      slotName: write.slotName,
      slotType: spec.type !== undefined ? spec.type : null,
      tier: result.tier,
      reason: result.reason,
      result,
    });
  }
  return outcomes;
}

export function applyPlanConfigToggle(session, nextConfig) {
  if (!session || typeof session !== 'object' || !session.manager || typeof session.manager.setConfig !== 'function') {
    throw new TypeError('applyPlanConfigToggle: session must be a plan runtime session');
  }
  return session.manager.setConfig(nextConfig);
}

export function summarizePlanSession(session) {
  if (!session || typeof session !== 'object' || !session.manager || !Array.isArray(session.registrations)) {
    throw new TypeError('summarizePlanSession: session must be a plan runtime session');
  }
  const components = session.registrations.map((reg) => {
    const state = session.manager.getComponentState(reg.componentKey);
    return {
      componentKey: reg.componentKey,
      templateId: reg.templateId,
      plannedMode: reg.plannedMode,
      plannedL1Allowed: reg.plannedL1Allowed,
      mode: state ? state.mode : 'off',
      status: state ? state.status : 'unregistered',
      engaged: Boolean(state && state.engaged && state.status === 'engaged'),
      pinnedL3: Boolean(state && state.pinnedL3),
      slotValues: state ? { ...state.slotValues } : {},
    };
  });
  components.sort((a, b) => compareCodeUnit(a.componentKey, b.componentKey));
  return {
    version: RUNTIME_INTEGRATION_VERSION,
    gameId: session.gameId,
    evidenceScope: { ...RUNTIME_INTEGRATION_EVIDENCE_SCOPE },
    plannedComponentCount: session.registrations.length,
    engagedComponentKeys: components.filter((c) => c.engaged).map((c) => c.componentKey).sort(compareCodeUnit),
    bypassedComponentKeys: components.filter((c) => !c.engaged).map((c) => c.componentKey).sort(compareCodeUnit),
    missingTemplateIds: [...session.missingTemplateIds],
    adaptErrors: session.adaptErrors.map((e) => ({ ...e })),
    components,
    stats: session.manager.getStats(),
    nativeWriteCount: session.nativeWrites.length,
    irUpdateCount: session.irUpdates.length,
  };
}
