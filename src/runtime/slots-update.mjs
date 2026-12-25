import { SET_F32, SET_U32, SET_VISIBLE } from '../ir/slots.mjs';
import { createTemplateRegistry } from './templates.mjs';
import { InstanceStore, resolveHandleRecord } from './instances.mjs';
import { FALLBACK_REASON_CODES, FALLBACK_REASON_COUNT, createMetrics } from './metrics.mjs';
import { TierController, defaultClock } from './fallback.mjs';
import {
  absoluteRect,
  canUseG0,
  getOffset,
  g0MissReason,
  hitTest as geometryHitTest,
  relativeRect,
  setG0Guard,
  setOffset,
} from './geometry.mjs';

function requireRuntimeRecord(runtime, handle) {
  if (!handle || typeof handle !== 'object' || handle.store !== runtime.store) {
    throw new TypeError('runtime: instance handle does not belong to this runtime');
  }
  return resolveHandleRecord(handle);
}

function resolveSlot(runtime, handle, slotName, expectedType) {
  const record = requireRuntimeRecord(runtime, handle);
  if (typeof slotName !== 'string' || slotName.length === 0) {
    throw new TypeError('runtime: slotName must be a non-empty string');
  }
  const template = record.template;
  const slot = template.slotMap.get(slotName);
  if (!slot) {
    throw new Error(`runtime: unknown slot '${slotName}' in template '${template.templateId}'`);
  }
  if (expectedType && slot.type !== expectedType) {
    throw new TypeError(`runtime: slot '${slotName}' in template '${template.templateId}' has type '${slot.type}', expected '${expectedType}'`);
  }
  return { record, template, slot };
}

function blockedResponse(runtime, handle) {
  runtime.tierController.recordBlocked(handle);
  return {
    tier: 3,
    reason: 'circuit-open',
    reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN,
    pinnedL3: true,
    changed: false,
    blocked: true,
  };
}

const TEXT_SLOT_FRAME_KEYS = Object.freeze([
  'fixedFrameWidth',
  'frameWidthFieldName',
  'widthTolerancePx',
  'fixedLineCount',
]);

function pickTextSlotFrameConfig(source) {
  if (!source || typeof source !== 'object') return null;
  let out = null;
  for (let i = 0; i < TEXT_SLOT_FRAME_KEYS.length; i += 1) {
    const key = TEXT_SLOT_FRAME_KEYS[i];
    if (source[key] !== undefined) {
      if (!out) out = {};
      out[key] = source[key];
    }
  }
  return out;
}

function pickSlotFrameConfig(source) {
  const nested = source && typeof source === 'object' ? pickTextSlotFrameConfig(source.textSlotFrame) : null;
  const direct = pickTextSlotFrameConfig(source);
  if (!nested && !direct) return null;
  return { ...(nested || {}), ...(direct || {}) };
}

function resolveTextSlotFramePlan(runtime, template, slot, opts) {
  const cfg = {};
  // Priority (later Object.assign wins): per-call opts > runtime.textSlotFrame/options > slot descriptor config.
  const localSlotCfg = runtime.textSlotFrameBySlot ? runtime.textSlotFrameBySlot.get(slot) : null;
  const parts = [
    localSlotCfg,
    pickSlotFrameConfig(slot),
    runtime.textSlotFrame,
    pickTextSlotFrameConfig(opts && opts.textSlotFrame),
    pickTextSlotFrameConfig(opts),
  ];
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i]) Object.assign(cfg, parts[i]);
  }
  const hasFrameWidthField = cfg.frameWidthFieldName !== undefined;
  const hasFixedFrameWidth = cfg.fixedFrameWidth !== undefined;
  if (!hasFrameWidthField && !hasFixedFrameWidth && cfg.widthTolerancePx === undefined) return null;

  let frameField = null;
  if (hasFrameWidthField) {
    if (typeof cfg.frameWidthFieldName !== 'string' || cfg.frameWidthFieldName.length === 0) {
      throw new TypeError('updateTextSlot: frameWidthFieldName must be a non-empty string');
    }
    frameField = template.fieldMap.get(cfg.frameWidthFieldName);
    if (!frameField) {
      throw new Error(`updateTextSlot: unknown frameWidthFieldName '${cfg.frameWidthFieldName}' in template '${template.templateId}'`);
    }
    if (frameField.type !== 'f32') {
      throw new TypeError(`updateTextSlot: frameWidthFieldName '${cfg.frameWidthFieldName}' must reference an f32 field, got '${frameField.type}'`);
    }
  }

  let fixedFrameWidth = null;
  if (hasFixedFrameWidth) {
    if (cfg.fixedFrameWidth === true) {
      fixedFrameWidth = true;
    } else if (typeof cfg.fixedFrameWidth === 'number' && Number.isFinite(cfg.fixedFrameWidth) && cfg.fixedFrameWidth >= 0) {
      fixedFrameWidth = Math.fround(cfg.fixedFrameWidth);
    } else {
      throw new RangeError(`updateTextSlot: fixedFrameWidth must be a non-negative finite number or true, got ${String(cfg.fixedFrameWidth)}`);
    }
  }

  let widthTolerancePx = 0;
  if (cfg.widthTolerancePx !== undefined) {
    if (typeof cfg.widthTolerancePx !== 'number' || !Number.isFinite(cfg.widthTolerancePx) || cfg.widthTolerancePx < 0) {
      throw new RangeError(`updateTextSlot: widthTolerancePx must be a non-negative finite number, got ${String(cfg.widthTolerancePx)}`);
    }
    widthTolerancePx = cfg.widthTolerancePx;
  }

  const expectedLineCount = cfg.fixedLineCount !== undefined ? cfg.fixedLineCount : 1;
  if (!Number.isInteger(expectedLineCount) || expectedLineCount < 1) {
    throw new RangeError(`updateTextSlot: fixedLineCount must be an integer >= 1, got ${String(expectedLineCount)}`);
  }

  // Field ownership is decided purely from static config/field offsets (never runtime numeric values):
  // - frameWidthFieldName set: main field is the frame field iff it IS that field; otherwise main field holds natural text width.
  // - numeric fixedFrameWidth (no frameWidthFieldName): admission cap only; main field always holds natural text width.
  // - fixedFrameWidth === true (or widthTolerancePx only): main field holds the frame width and is never overwritten.
  const mainIsFrameField = frameField
    ? frameField.offset === slot.fieldOffset
    : !(typeof fixedFrameWidth === 'number');

  return {
    frameField,
    fixedFrameWidth,
    widthTolerancePx,
    expectedLineCount,
    mainIsFrameField,
  };
}

function internContentId(runtime, text) {
  let contentId = runtime.contentIntern.get(text);
  if (contentId === undefined) {
    const next = runtime.nextContentId;
    if (!Number.isInteger(next) || next < 1 || next > 0xffffffff) {
      throw new RangeError(`updateTextSlot: content intern table exhausted u32 ids (nextContentId ${String(next)})`);
    }
    contentId = next;
    runtime.nextContentId = next + 1;
    runtime.contentIntern.set(text, contentId);
  }
  if (!Number.isInteger(contentId) || contentId < 0 || contentId > 0xffffffff) {
    throw new RangeError(`updateTextSlot: content intern table contains invalid id ${String(contentId)}`);
  }
  return contentId;
}

function countExplicitLines(text) {
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10) lines += 1;
    else if (code === 13) {
      lines += 1;
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) i += 1;
    }
  }
  return lines;
}

function updateTextSlotInFixedFrame(runtime, handle, record, slot, text, measured, width, framePlan) {
  const f32View = record.views.f32;
  const u32View = record.views.u32;
  const currentWidth = f32View[slot.fieldIndex];
  const hasNumericFrameWidth = typeof framePlan.fixedFrameWidth === 'number';
  const frameWidth = framePlan.frameField && !hasNumericFrameWidth
    ? f32View[framePlan.frameField.index]
    : (hasNumericFrameWidth ? framePlan.fixedFrameWidth : currentWidth);
  const mainIsFrameField = framePlan.mainIsFrameField;
  const maxWidth = frameWidth + framePlan.widthTolerancePx;

  const reject = (reason, extra) => {
    runtime.tierController.recordTier(handle, 2, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
    return {
      tier: 2,
      reason,
      reasonCode: FALLBACK_REASON_CODES.L1_ADMISSION_FAIL,
      changed: false,
      ...extra,
      pinnedL3: runtime.tierController.isPinned(handle),
    };
  };

  if (!Number.isFinite(frameWidth) || frameWidth < 0) {
    return reject('invalid-frame-width', { frameWidth, nextWidth: width });
  }

  if (countExplicitLines(text) > framePlan.expectedLineCount) {
    return reject('line-count-changed', { frameWidth, maxWidth, currentWidth, nextWidth: width });
  }
  const measuredLineCount = measured && typeof measured === 'object' ? measured.lineCount : undefined;
  if (measuredLineCount !== undefined) {
    if (!Number.isInteger(measuredLineCount) || measuredLineCount < 1) {
      return reject('line-count-invalid', {
        frameWidth,
        maxWidth,
        currentWidth,
        nextWidth: width,
        lineCount: measuredLineCount,
      });
    }
    if (measuredLineCount > framePlan.expectedLineCount) {
      return reject('line-count-changed', { frameWidth, maxWidth, currentWidth, nextWidth: width });
    }
  }

  if (width > maxWidth) {
    return reject('width-exceeds-frame', {
      frameWidth,
      maxWidth,
      currentWidth,
      nextWidth: width,
    });
  }

  const previousText = record.slotText[slot.index];
  if (previousText === text) {
    runtime.tierController.recordTier(handle, 1, 0);
    return {
      tier: 1,
      reason: 'same-value',
      reasonCode: 0,
      changed: false,
      width,
      frameWidth,
      contentId: u32View[slot.contentFieldIndex],
      writes: 0,
      dirtyRanges: record.dirty.snapshot().dirtyRanges,
      pinnedL3: runtime.tierController.isPinned(handle),
    };
  }

  const contentId = internContentId(runtime, text);

  const ops = mainIsFrameField
    ? [[SET_U32, slot.contentFieldOffset, contentId]]
    : [
      [SET_F32, slot.fieldOffset, width],
      [SET_U32, slot.contentFieldOffset, contentId],
    ];
  const result = runtime.store.writeSlotOps(handle, ops);
  record.slotText[slot.index] = text;
  runtime.metrics.recordSlotWrite(result.writes);
  runtime.tierController.recordTier(handle, 1, 0);
  return {
    tier: 1,
    reason: 'ok',
    reasonCode: 0,
    changed: true,
    width,
    frameWidth,
    contentId,
    writes: result.writes,
    dirtyRanges: result.dirtyRanges,
    pinnedL3: runtime.tierController.isPinned(handle),
  };
}

export function updateTextSlot(runtime, handle, slotName, text, options) {
  const { record, template, slot } = resolveSlot(runtime, handle, slotName, 'text');
  if (typeof text !== 'string') {
    throw new TypeError(`updateTextSlot: text must be a string, got ${typeof text}`);
  }
  if (runtime.tierController.isPinned(handle)) return blockedResponse(runtime, handle);

  if (slot.intrinsicWidthIsolation !== true) {
    runtime.tierController.recordTier(handle, 2, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
    return {
      tier: 2,
      reason: 'text-slot-not-isolated',
      reasonCode: FALLBACK_REASON_CODES.L1_ADMISSION_FAIL,
      changed: false,
      pinnedL3: runtime.tierController.isPinned(handle),
    };
  }

  const opts = options || {};
  const provider = opts.advanceProvider !== undefined ? opts.advanceProvider : runtime.advanceProvider;
  if (typeof provider !== 'function') {
    runtime.tierController.recordTier(handle, 2, FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS);
    return {
      tier: 2,
      reason: 'advance-provider-missing',
      reasonCode: FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS,
      changed: false,
      pinnedL3: runtime.tierController.isPinned(handle),
    };
  }

  let measured;
  try {
    measured = provider(text, {
      handle,
      templateId: template.templateId,
      slotName: slot.name,
      slot,
      view: record.views,
      metricsRev: record.g0.metricsRev,
      rootPx: record.g0.rootPx,
    });
  } catch (err) {
    runtime.tierController.recordTier(handle, 2, FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS);
    return {
      tier: 2,
      reason: 'advance-provider-error',
      reasonCode: FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS,
      changed: false,
      pinnedL3: runtime.tierController.isPinned(handle),
      error: err && err.message ? err.message : String(err),
    };
  }

  let rawWidth;
  if (typeof measured === 'number') rawWidth = measured;
  else if (measured && typeof measured === 'object' && typeof measured.width === 'number') rawWidth = measured.width;
  else rawWidth = NaN;
  const width = Math.fround(rawWidth);
  if (typeof rawWidth !== 'number' || !Number.isFinite(rawWidth) || !Number.isFinite(width) || width < 0) {
    runtime.tierController.recordTier(handle, 2, FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS);
    return {
      tier: 2,
      reason: 'advance-provider-missing',
      reasonCode: FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS,
      changed: false,
      pinnedL3: runtime.tierController.isPinned(handle),
    };
  }

  const framePlan = resolveTextSlotFramePlan(runtime, template, slot, opts);
  if (framePlan) {
    return updateTextSlotInFixedFrame(runtime, handle, record, slot, text, measured, width, framePlan);
  }

  const f32View = record.views.f32;
  const u32View = record.views.u32;
  const currentWidth = f32View[slot.fieldIndex];
  if (width !== currentWidth) {
    runtime.tierController.recordTier(handle, 2, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
    return {
      tier: 2,
      reason: 'width-changed',
      reasonCode: FALLBACK_REASON_CODES.L1_ADMISSION_FAIL,
      changed: false,
      currentWidth,
      nextWidth: width,
      pinnedL3: runtime.tierController.isPinned(handle),
    };
  }

  const previousText = record.slotText[slot.index];
  if (previousText === text) {
    runtime.tierController.recordTier(handle, 1, 0);
    return {
      tier: 1,
      reason: 'same-value',
      reasonCode: 0,
      changed: false,
      width: currentWidth,
      contentId: u32View[slot.contentFieldIndex],
      writes: 0,
      dirtyRanges: record.dirty.snapshot().dirtyRanges,
      pinnedL3: runtime.tierController.isPinned(handle),
    };
  }

  const contentId = internContentId(runtime, text);

  const result = runtime.store.writeSlotOps(handle, [
    [SET_F32, slot.fieldOffset, width],
    [SET_U32, slot.contentFieldOffset, contentId],
  ]);
  record.slotText[slot.index] = text;
  runtime.metrics.recordSlotWrite(result.writes);
  runtime.tierController.recordTier(handle, 1, 0);
  return {
    tier: 1,
    reason: 'ok',
    reasonCode: 0,
    changed: true,
    width,
    contentId,
    writes: result.writes,
    dirtyRanges: result.dirtyRanges,
    pinnedL3: runtime.tierController.isPinned(handle),
  };
}

export function updateProgressSlot(runtime, handle, slotName, value) {
  const { record, slot } = resolveSlot(runtime, handle, slotName, 'progress');
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`updateProgressSlot: value must be a finite number, got ${String(value)}`);
  }
  if (value < 0 || value > 1) {
    throw new RangeError(`updateProgressSlot: value must be within [0, 1], got ${value}`);
  }
  if (runtime.tierController.isPinned(handle)) return blockedResponse(runtime, handle);

  const rounded = Math.fround(value);
  const current = record.views.f32[slot.fieldIndex];
  if (rounded === current) {
    runtime.tierController.recordTier(handle, 1, 0);
    return {
      tier: 1,
      reason: 'same-value',
      reasonCode: 0,
      changed: false,
      value: current,
      writes: 0,
      dirtyRanges: record.dirty.snapshot().dirtyRanges,
      pinnedL3: runtime.tierController.isPinned(handle),
    };
  }

  const result = runtime.store.writeSlotOps(handle, [[SET_F32, slot.fieldOffset, rounded]]);
  runtime.metrics.recordSlotWrite(result.writes);
  runtime.tierController.recordTier(handle, 1, 0);
  return {
    tier: 1,
    reason: 'ok',
    reasonCode: 0,
    changed: true,
    value: rounded,
    writes: result.writes,
    dirtyRanges: result.dirtyRanges,
    pinnedL3: runtime.tierController.isPinned(handle),
  };
}

export function updateVisibilitySlot(runtime, handle, slotName, visible) {
  const { record, slot } = resolveSlot(runtime, handle, slotName, 'visibility');
  let value;
  if (typeof visible === 'boolean') value = visible ? 1 : 0;
  else if (visible === 0 || visible === 1) value = visible;
  else throw new TypeError(`updateVisibilitySlot: visible must be boolean or 0/1, got ${String(visible)}`);
  if (runtime.tierController.isPinned(handle)) return blockedResponse(runtime, handle);

  const current = record.views.u16[slot.fieldIndex];
  if (current === value) {
    runtime.tierController.recordTier(handle, 1, 0);
    return {
      tier: 1,
      reason: 'same-value',
      reasonCode: 0,
      changed: false,
      visible: value === 1,
      value,
      writes: 0,
      dirtyRanges: record.dirty.snapshot().dirtyRanges,
      pinnedL3: runtime.tierController.isPinned(handle),
    };
  }

  const result = runtime.store.writeSlotOps(handle, [[SET_VISIBLE, slot.fieldOffset, value]]);
  runtime.metrics.recordSlotWrite(result.writes);
  runtime.tierController.recordTier(handle, 1, 0);
  return {
    tier: 1,
    reason: 'ok',
    reasonCode: 0,
    changed: true,
    visible: value === 1,
    value,
    writes: result.writes,
    dirtyRanges: result.dirtyRanges,
    pinnedL3: runtime.tierController.isPinned(handle),
  };
}

export function updateStateSlot(runtime, handle, slotName, stateId) {
  const { record, template, slot } = resolveSlot(runtime, handle, slotName, 'state');
  if (!Number.isInteger(stateId) || stateId < 0 || stateId > 0xffffffff) {
    throw new RangeError(`updateStateSlot: stateId must be a u32 integer, got ${String(stateId)}`);
  }
  const statePatch = slot.statePatch;
  if (statePatch && stateId >= statePatch.stateCount) {
    throw new RangeError(`updateStateSlot: unknown state ${stateId} for slot '${slotName}' (stateCount=${statePatch.stateCount}) in template '${template.templateId}'`);
  }
  if (runtime.tierController.isPinned(handle)) return blockedResponse(runtime, handle);

  const current = record.views.u32[slot.fieldIndex];
  if (current === stateId) {
    runtime.tierController.recordTier(handle, 1, 0);
    return {
      tier: 1,
      reason: 'same-value',
      reasonCode: 0,
      changed: false,
      stateId,
      writes: 0,
      dirtyRanges: record.dirty.snapshot().dirtyRanges,
      pinnedL3: runtime.tierController.isPinned(handle),
    };
  }
  if (!statePatch) {
    runtime.tierController.recordTier(handle, 2, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
    return {
      tier: 2,
      reason: 'state-patch-missing',
      reasonCode: FALLBACK_REASON_CODES.L1_ADMISSION_FAIL,
      changed: false,
      stateId,
      pinnedL3: runtime.tierController.isPinned(handle),
    };
  }

  const batches = statePatch.compiledBatchesPerState[stateId];
  const result = runtime.store.applyCompiledBatches(handle, batches);
  runtime.metrics.recordSlotWrite(result.writes);
  runtime.tierController.recordTier(handle, 1, 0);
  return {
    tier: 1,
    reason: 'ok',
    reasonCode: 0,
    changed: true,
    stateId,
    writes: result.writes,
    dirtyRanges: result.dirtyRanges,
    pinnedL3: runtime.tierController.isPinned(handle),
  };
}

export function updateGeometryOffset(runtime, handle, dx, dy, guard) {
  requireRuntimeRecord(runtime, handle);
  if (typeof dx !== 'number' || !Number.isFinite(dx)) {
    throw new TypeError(`updateGeometryOffset: dx must be a finite number, got ${String(dx)}`);
  }
  if (typeof dy !== 'number' || !Number.isFinite(dy)) {
    throw new TypeError(`updateGeometryOffset: dy must be a finite number, got ${String(dy)}`);
  }
  const nextX = Math.fround(dx);
  const nextY = Math.fround(dy);
  if (!Number.isFinite(nextX)) {
    throw new RangeError(`updateGeometryOffset: dx overflows float32 (${dx})`);
  }
  if (!Number.isFinite(nextY)) {
    throw new RangeError(`updateGeometryOffset: dy overflows float32 (${dy})`);
  }
  if (runtime.tierController.isPinned(handle)) return blockedResponse(runtime, handle);

  if (!canUseG0(handle, guard)) {
    const reason = g0MissReason(handle, guard);
    const reasonCode = reason === 'g0-global-epoch-changed'
      ? FALLBACK_REASON_CODES.GLOBAL_EPOCH_CHANGED
      : FALLBACK_REASON_CODES.L1_ADMISSION_FAIL;
    runtime.tierController.recordTier(handle, 2, reasonCode);
    return {
      tier: 2,
      reason,
      reasonCode,
      changed: false,
      pinnedL3: runtime.tierController.isPinned(handle),
    };
  }

  const before = getOffset(handle);
  const applied = setOffset(handle, nextX, nextY);
  const changed = before.x !== applied.x || before.y !== applied.y || applied.changed;
  runtime.tierController.recordTier(handle, 1, 0);
  return {
    tier: 1,
    reason: 'ok',
    reasonCode: 0,
    changed,
    offset: { x: applied.x, y: applied.y },
    rect: absoluteRect(handle),
    pinnedL3: runtime.tierController.isPinned(handle),
  };
}

export function fallbackToL3(runtime, handle, reasonCode = FALLBACK_REASON_CODES.OTHER) {
  const record = requireRuntimeRecord(runtime, handle);
  if (!Number.isInteger(reasonCode) || reasonCode < 0 || reasonCode >= FALLBACK_REASON_COUNT) {
    throw new RangeError(`fallbackToL3: reasonCode must be an integer in [0, ${FALLBACK_REASON_COUNT - 1}], got ${String(reasonCode)}`);
  }
  const template = record.template;
  if (runtime.tierController.isPinned(handle)) {
    const blocked = runtime.tierController.recordBlocked(handle);
    return {
      ...blocked,
      reason: 'circuit-open',
      templateId: template.templateId,
    };
  }
  const result = runtime.tierController.recordTier(handle, 3, reasonCode);
  return {
    ...result,
    reason: 'l3-fallback',
    templateId: template.templateId,
  };
}

export function createRuntime(options = {}) {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('createRuntime: options must be an object');
  }
  let registry = options.registry;
  if (!registry) registry = createTemplateRegistry();
  const localTextSlotFrameBySlot = new WeakMap();
  if (options.templates !== undefined) {
    if (!Array.isArray(options.templates)) throw new TypeError('createRuntime: options.templates must be an array of descriptors');
    for (const descriptor of options.templates) {
      const alreadyRegistered = descriptor && typeof descriptor === 'object' && typeof registry.has === 'function'
        && registry.has(descriptor.templateId);
      const registered = alreadyRegistered ? registry.get(descriptor.templateId) : registry.register(descriptor);
      if (descriptor && Array.isArray(descriptor.slots) && registered && registered.slotMap) {
        for (const rawSlot of descriptor.slots) {
          if (!rawSlot || typeof rawSlot !== 'object' || typeof rawSlot.name !== 'string') continue;
          const part = pickSlotFrameConfig(rawSlot);
          if (!part) continue;
          const normalizedSlot = registered.slotMap.get(rawSlot.name);
          if (normalizedSlot) {
            const prev = localTextSlotFrameBySlot.get(normalizedSlot);
            localTextSlotFrameBySlot.set(normalizedSlot, prev ? { ...prev, ...part } : part);
          }
        }
      }
    }
  }
  if (typeof registry.get !== 'function' || typeof registry.register !== 'function') {
    throw new TypeError('createRuntime: options.registry must be a template registry');
  }
  const store = options.store || new InstanceStore(registry);
  const metrics = options.metrics || createMetrics();
  const clock = options.clock || defaultClock;
  const tierController = options.tierController || new TierController({ clock, metrics });
  const metricsRev = options.metricsRev !== undefined ? options.metricsRev : 0;
  const rootPx = options.rootPx !== undefined ? options.rootPx : 16;
  if (typeof metricsRev !== 'number' || !Number.isFinite(metricsRev)) {
    throw new TypeError('createRuntime: metricsRev must be a finite number');
  }
  if (typeof rootPx !== 'number' || !Number.isFinite(rootPx)) {
    throw new TypeError('createRuntime: rootPx must be a finite number');
  }

  const runtime = {
    registry,
    store,
    metrics,
    clock,
    tierController,
    advanceProvider: options.advanceProvider || null,
    textSlotFrame: { ...(pickTextSlotFrameConfig(options.textSlotFrame) || {}), ...(pickTextSlotFrameConfig(options) || {}) },
    textSlotFrameBySlot: localTextSlotFrameBySlot,
    contentIntern: new Map(),
    nextContentId: 1,
    mounted: [],
    g0Defaults: { metricsRev, rootPx },
    mountInstance(templateId, initialSlotValues) {
      const handle = store.mountInstance(templateId, initialSlotValues);
      tierController.attach(handle);
      setG0Guard(handle, runtime.g0Defaults);
      runtime.mounted.push(handle);
      return handle;
    },
    unmountInstance(handle) {
      if (!handle || typeof handle !== 'object' || handle.store !== store) {
        throw new TypeError('runtime.unmountInstance: instance handle does not belong to this runtime');
      }
      store._requireRecord(handle);
      tierController.detach(handle);
      const info = store.unmountInstance(handle);
      for (let i = runtime.mounted.length - 1; i >= 0; i -= 1) {
        const entry = runtime.mounted[i];
        if (entry === handle || (entry && entry.store === store && entry.slotId === info.slotId)) {
          runtime.mounted.splice(i, 1);
        }
      }
      return info;
    },
    getDirty(handle) {
      return store.getDirty(handle);
    },
    takeDirty(handle) {
      return store.takeDirty(handle);
    },
    clearDirty(handle) {
      return store.clearDirty(handle);
    },
    getInstanceView(handle) {
      return store.getInstanceView(handle);
    },
    readField(handle, fieldName) {
      return store.readField(handle, fieldName);
    },
    readFieldByOffset(handle, fieldType, offset) {
      return store.readFieldByOffset(handle, fieldType, offset);
    },
    writeField(handle, fieldName, value) {
      return store.writeField(handle, fieldName, value);
    },
    writeSlotOps(handle, ops) {
      return store.writeSlotOps(handle, ops);
    },
    absoluteRect(handle) {
      return absoluteRect(handle);
    },
    relativeRect(handle) {
      return relativeRect(handle);
    },
    setG0Guard(handle, guard) {
      return setG0Guard(handle, guard);
    },
    canUseG0(handle, guard) {
      return canUseG0(handle, guard);
    },
    hitTest(x, y, ordered) {
      return geometryHitTest(ordered || runtime.mounted, x, y);
    },
    snapshotMetrics() {
      return metrics.snapshot();
    },
  };

  runtime.updateTextSlot = (handle, slotName, text, updateOptions) => updateTextSlot(runtime, handle, slotName, text, updateOptions);
  runtime.updateProgressSlot = (handle, slotName, value) => updateProgressSlot(runtime, handle, slotName, value);
  runtime.updateVisibilitySlot = (handle, slotName, visible) => updateVisibilitySlot(runtime, handle, slotName, visible);
  runtime.updateStateSlot = (handle, slotName, stateId) => updateStateSlot(runtime, handle, slotName, stateId);
  runtime.updateGeometryOffset = (handle, dx, dy, guard) => updateGeometryOffset(runtime, handle, dx, dy, guard);
  runtime.fallbackToL3 = (handle, reasonCode) => fallbackToL3(runtime, handle, reasonCode);

  return runtime;
}
