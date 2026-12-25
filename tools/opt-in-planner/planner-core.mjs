import {
  COMPONENT_KEYS,
  KNOWN_GAME_IDS,
  OPT_IN_MODES,
  OPT_IN_SCHEMA_VERSION,
  deepFreeze,
  resolveComponentOptIn,
  validateOptInConfig,
} from '../../src/opt-in/config.mjs';
import { SLOT_TYPES } from '../../src/runtime/templates.mjs';

export const PLANNER_VERSION = 'opt-in-planner-v1';
export const BUILTIN_EXAMPLE_GAMES = Object.freeze(['clash-royale', 'boxhead', 'brick-breaker', 'sheep-sheep']);
export const DEFAULT_PLANNER_GAME_ID = 'clash-royale';

const IDENT_RE = /^[A-Za-z_$][\w$-]*$/;
const INTRINSIC_WIDTH_ISOLATION_FLAG = 0x01;
// M154 src/opt-in/config.mjs ENGINE_SLOT_TYPES: opt-in manager has no image updater,
// so validateSlotSpec rejects type:'image'. The planner must never emit such slots.
const ENGINE_SLOT_TYPES = Object.freeze(['text', 'progress', 'state', 'visibility']);
// M154 reserved/prototype-dangerous component keys rejected by validateOptInConfig.
const RESERVED_COMPONENT_KEYS = new Set(['enabled', '__proto__', 'constructor', 'prototype']);

const TARGET_TYPE_POOL = Object.freeze({
  f32: 'f32', float32: 'f32',
  u32: 'u32', uint32: 'u32',
  i32: 'u32', int32: 'u32',
  u16: 'u16', uint16: 'u16',
  u8: 'u8', uint8: 'u8',
  i16: 'u16', int16: 'u16',
});

const POOL_FOR_TARGET_CODE = Object.freeze({ 1: 'f32', 2: 'u32', 3: 'u32', 4: 'u16', 5: 'u8', 6: 'u16' });
const POOL_BYTES = Object.freeze({ f32: 4, u32: 4, i32: 4, u16: 2, u8: 1 });
const POOL_ORDER = Object.freeze(['f32', 'u32', 'i32', 'u16', 'u8']);

const KIND_CODE_TO_TYPE = Object.freeze({
  1: 'text',
  2: 'image',
  3: 'progress',
  4: 'state',
  5: 'visibility',
});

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

const COMPATIBLE_DOM_KINDS = Object.freeze({
  text: Object.freeze(['text']),
  image: Object.freeze(['attr']),
  progress: Object.freeze(['progress', 'style', 'attr']),
  state: Object.freeze(['state', 'class', 'attr']),
  visibility: Object.freeze(['visibility', 'attr', 'class']),
});

const PREFERRED_DOM_KIND = Object.freeze({
  text: 'text',
  progress: 'progress',
  state: 'state',
  visibility: 'visibility',
});

const SLOT_SPEC_ALLOWED_KEYS = Object.freeze([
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

const BUDGET_ALLOWED_KEYS = Object.freeze([
  'maxL3PerWindow',
  'l3WindowMs',
  'windowMs',
  'pinDurationMs',
  'maxFrameMs',
  'maxWallToSettledMs',
]);

function compareCodeUnit(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

function compareByKey(keyFn) {
  return (a, b) => compareCodeUnit(keyFn(a), keyFn(b));
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyTrimmed(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim();
}

function ownHas(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function setOwnKey(obj, key, value) {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function align4(value) {
  return Math.ceil(value / 4) * 4;
}

function sanitizeReasonText(value) {
  if (value === undefined || value === null) return '';
  return String(value)
    .replace(/\\\\[^\s'"<>\]]+/g, '<path>')
    .replace(/[A-Za-z]:\\[^\s'"<>\]]+/g, '<path>')
    .replace(/[A-Za-z]:\/[^\s'"<>\]]+/g, '<path>')
    .replace(/\bfile:\/\/[^\s'"<>\]]+/g, '<path>')
    .replace(/(^|[\s'"([{<:=;,])\/(?:[\w.\-~]+\/)+[\w.\-~]*/g, '$1<path>')
    .replace(/(^|[\s'"([{<:=;,])\/[\w.\-~]+(?:\.[\w.\-~]+)+/g, '$1<path>');
}

function containsWindowsOrUnixAbsolutePath(value) {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (/^[A-Za-z]:[\\/]/.test(v)
    || /^file:\/\//i.test(v)
    || v.startsWith('/')
    || v.startsWith('\\')) {
    return true;
  }
  if (/^[A-Za-z][\w+.-]*:/.test(v)) {
    const rest = v.slice(v.indexOf(':') + 1);
    if (/^[\\/]/.test(rest) || /^[A-Za-z]:[\\/]/.test(rest) || /^\/\//.test(rest) || /^file:\/\//i.test(rest)) {
      return true;
    }
    if (rest.includes('://')) return true;
  }
  return /:(?:[A-Za-z]:)?[\\/]/.test(v) || /:\/\//.test(v);
}

function sanitizeReportStrings(value) {
  if (typeof value === 'string') return sanitizeReasonText(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeReportStrings(item));
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) {
      setOwnKey(out, key, sanitizeReportStrings(value[key]));
    }
    return out;
  }
  return value;
}

function assertNoAbsolutePathLeak(value, label) {
  if (typeof value !== 'string' || value === '') return;
  if (containsWindowsOrUnixAbsolutePath(value)) {
    throw new TypeError(`${label} 含绝对路径样式文本，planner 拒绝将其写进 opt-in config/report（请改用命名空间 templateId/槽名，不要传入本机文件路径）`);
  }
}

function toArrayOrNull(value) {
  return Array.isArray(value) ? value : null;
}

export function deriveRuntimeTemplateId(raw, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  if (typeof raw === 'string') return raw;
  if (!isPlainObject(raw)) return null;
  if (isNonEmptyTrimmed(raw.runtimeTemplateId)) return raw.runtimeTemplateId;
  if (isNonEmptyTrimmed(raw.runtimeId)) return raw.runtimeId;
  if (typeof raw.templateId === 'string' && isNonEmptyTrimmed(raw.templateId)) return raw.templateId;
  if (typeof raw.air1TemplateId === 'string' && isNonEmptyTrimmed(raw.air1TemplateId)) return raw.air1TemplateId;

  const namespace = typeof raw.namespace === 'string' && raw.namespace.trim() !== ''
    ? raw.namespace
    : (typeof opts.namespace === 'string' && opts.namespace.trim() !== '' ? opts.namespace : 'air1');
  const rawIndex = raw.templateIndex !== undefined ? raw.templateIndex : raw.localTemplateIndex;
  const templateIndex = Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0;
  if (isNonEmptyTrimmed(raw.templateSourceId)) {
    if (isNonEmptyTrimmed(raw.variantKey)) {
      return `${namespace}:${raw.templateSourceId}#${raw.variantKey}`;
    }
    return `${namespace}:${raw.templateSourceId}#variantless-i${templateIndex}`;
  }
  if (typeof raw.templateId === 'number' && Number.isInteger(raw.templateId)) {
    return `${namespace}:tpl:${raw.templateId}#i${templateIndex}`;
  }
  if (Number.isInteger(raw.templateKeyU32)) {
    return `${namespace}:key:${raw.templateKeyU32 >>> 0}#i${templateIndex}`;
  }
  return null;
}

function normalizeSlotType(rawSlot) {
  const candidates = [
    rawSlot.type,
    rawSlot.slotType,
    rawSlot.kind,
    rawSlot.slotKind,
    rawSlot.m0aSlotType,
  ];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    if (typeof candidate === 'number' && Number.isInteger(candidate)) {
      if (KIND_CODE_TO_TYPE[candidate]) return KIND_CODE_TO_TYPE[candidate];
      return `unknown-kind-${candidate}`;
    }
    if (typeof candidate !== 'string') return 'unsupported-slot-type';
    const trimmed = candidate.trim();
    if (trimmed === '') continue;
    const lower = trimmed.toLowerCase();
    if (SLOT_TYPES.includes(lower)) return lower;
    if (lower === 'attr' || lower === 'class' || lower === 'style') return `dom:${lower}`;
    const m0aMap = {
      textslot: 'text',
      attrslot: 'state',
      classslot: 'state',
      styleslot: 'progress',
      fragmentslot: 'visibility',
      'list-slot': 'visibility',
    };
    if (m0aMap[lower]) return m0aMap[lower];
    return trimmed;
  }
  return null;
}

function readSlotFlags(rawSlot) {
  if (Number.isInteger(rawSlot.slotFlags)) return rawSlot.slotFlags;
  if (Number.isInteger(rawSlot.flags)) return rawSlot.flags;
  return null;
}

function readIntrinsicWidthIsolation(rawSlot, slotFlags) {
  const fromFlags = slotFlags !== null ? (slotFlags & INTRINSIC_WIDTH_ISOLATION_FLAG) !== 0 : false;
  if (typeof rawSlot.intrinsicWidthIsolation === 'boolean') {
    return { value: rawSlot.intrinsicWidthIsolation, fromFlags };
  }
  return { value: fromFlags, fromFlags };
}

function normalizeDescriptorSlot(rawSlot, position) {
  if (!isPlainObject(rawSlot)) {
    return { name: `__invalid_${position}`, validDescriptor: false, rawType: typeof rawSlot, reason: '槽位描述符不是普通对象' };
  }
  const name = rawSlot.name !== undefined ? rawSlot.name : rawSlot.slotName;
  if (!isNonEmptyTrimmed(name)) {
    return {
      name: typeof name === 'string' ? name : '',
      localIndex: Number.isInteger(rawSlot.localIndex) ? rawSlot.localIndex : (Number.isInteger(rawSlot.localSlotIndex) ? rawSlot.localSlotIndex : position),
      validDescriptor: false,
      rawType: rawSlot.type !== undefined ? rawSlot.type : rawSlot.kind,
      reason: '模板槽名缺失、为空或未 trim',
    };
  }
  const slotFlags = readSlotFlags(rawSlot);
  const iso = readIntrinsicWidthIsolation(rawSlot, slotFlags);
  const rawType = normalizeSlotType(rawSlot);
  const domKindHint = typeof rawType === 'string' && rawType.startsWith('dom:') ? rawType.slice(4) : null;
  const irTypeOverride = SLOT_TYPES.includes(rawSlot.irType) ? rawSlot.irType : (SLOT_TYPES.includes(rawSlot.valueTypeHint) ? rawSlot.valueTypeHint : null);
  const type = domKindHint ? irTypeOverride : rawType;
  const localIndex = Number.isInteger(rawSlot.localIndex)
    ? rawSlot.localIndex
    : (Number.isInteger(rawSlot.localSlotIndex)
      ? rawSlot.localSlotIndex
      : (Number.isInteger(rawSlot.slotLocalIndex) ? rawSlot.slotLocalIndex : position));
  const rawByteOffset = rawSlot.byteOffset !== undefined
    ? rawSlot.byteOffset
    : (rawSlot.fieldByteOffset !== undefined ? rawSlot.fieldByteOffset : rawSlot.fieldByteOffsetInInstanceBlock);
  const hasByteOffsetValue = rawByteOffset !== undefined && rawByteOffset !== null;
  const byteOffset = hasByteOffsetValue ? rawByteOffset : null;
  const rawTarget = rawSlot.targetType !== undefined ? rawSlot.targetType : rawSlot.targetTypeCode;
  const targetTypeName = typeof rawTarget === 'string'
    ? rawTarget
    : (typeof rawTarget === 'number' && POOL_FOR_TARGET_CODE[rawTarget] ? POOL_FOR_TARGET_CODE[rawTarget] : null);
  const targetPoolKey = typeof rawTarget === 'number'
    ? (POOL_FOR_TARGET_CODE[rawTarget] || null)
    : (typeof rawTarget === 'string' ? (TARGET_TYPE_POOL[rawTarget.toLowerCase()] || null) : null);
  const attrMatch = /^AttrSlot_([A-Za-z_:][A-Za-z0-9_:.-]*)_[0-9]+(?:__[0-9]+)?$/.exec(name);
  const inferredAttrName = typeof rawSlot.attrName === 'string'
    ? rawSlot.attrName
    : (attrMatch ? attrMatch[1] : (rawSlot.m0aSlotType === 'AttrSlot' ? undefined : undefined));
  return {
    name,
    syntheticNameUncertain: rawSlot.syntheticNameUncertain === true,
    localIndex,
    type: domKindHint ? null : type,
    domKindHint,
    targetType: targetTypeName,
    targetTypeCode: typeof rawTarget === 'number' ? rawTarget : (typeof rawTarget === 'string' ? ({ f32: 1, float32: 1, u32: 2, uint32: 2, i32: 3, int32: 3, u16: 4, uint16: 4, u8: 5, uint8: 5, i16: 6, int16: 6 })[rawTarget.toLowerCase()] || null : null),
    poolKey: targetPoolKey,
    byteOffset,
    hasExplicitByteOffset: hasByteOffsetValue,
    widthByteOffset: rawSlot.widthByteOffset !== undefined ? rawSlot.widthByteOffset : (rawSlot.textWidthByteOffset !== undefined ? rawSlot.textWidthByteOffset : undefined),
    contentByteOffset: rawSlot.contentByteOffset !== undefined ? rawSlot.contentByteOffset : (rawSlot.contentFieldByteOffset !== undefined ? rawSlot.contentFieldByteOffset : undefined),
    slotFlags,
    intrinsicWidthIsolation: iso.value,
    isoFlagBit: iso.fromFlags || iso.value,
    m0aSlotType: typeof rawSlot.m0aSlotType === 'string' ? rawSlot.m0aSlotType : null,
    stateIds: Array.isArray(rawSlot.stateIds) ? rawSlot.stateIds.slice() : undefined,
    fixedOuterFrame: rawSlot.fixedOuterFrame === true ? true : undefined,
    ownerNodeLocalIndex: Number.isInteger(rawSlot.ownerNodeLocalIndex) ? rawSlot.ownerNodeLocalIndex : null,
    min: typeof rawSlot.min === 'number' && Number.isFinite(rawSlot.min) && rawSlot.min >= 0 ? rawSlot.min : undefined,
    max: typeof rawSlot.max === 'number' && Number.isFinite(rawSlot.max) && rawSlot.max >= 0 ? rawSlot.max : undefined,
    statePatch: rawSlot.statePatch !== undefined ? rawSlot.statePatch : null,
    fieldName: typeof rawSlot.fieldName === 'string' ? rawSlot.fieldName : null,
    rawDomKind: rawSlot.domKind !== undefined ? rawSlot.domKind : (rawSlot.writeKind !== undefined ? rawSlot.writeKind : null),
    attrName: inferredAttrName,
    prop: typeof rawSlot.prop === 'string' ? rawSlot.prop : (typeof rawSlot.property === 'string' ? rawSlot.property : undefined),
    selector: typeof rawSlot.selector === 'string' ? rawSlot.selector : undefined,
    stateMap: isPlainObject(rawSlot.stateMap) ? rawSlot.stateMap : undefined,
    valueMap: isPlainObject(rawSlot.valueMap) ? rawSlot.valueMap : undefined,
    validDescriptor: true,
  };
}

function normalizeTemplateRecord(raw, contextLabel, sourceLabel) {
  const label = (contextLabel || 'template').replace(/\[[^\]]+\]/g, '[]');
  if (!isPlainObject(raw)) {
    throw new TypeError(`${label} 必须是普通对象（模板描述符）`);
  }
  let rawSlots = null;
  if (Array.isArray(raw.slots)) {
    rawSlots = raw.slots;
  } else if (Array.isArray(raw.descriptors)) {
    rawSlots = raw.descriptors;
  } else if (isPlainObject(raw.slots)) {
    rawSlots = Object.keys(raw.slots).sort(compareCodeUnit).map((key) => {
      const value = raw.slots[key];
      return isPlainObject(value) && value.name === undefined ? { ...value, name: key } : value;
    });
  }

  const runtimeTemplateId = deriveRuntimeTemplateId(raw);
  assertNoAbsolutePathLeak(runtimeTemplateId, `${label} 的 templateId`);
  if (typeof runtimeTemplateId !== 'string' || runtimeTemplateId.trim() === '' || runtimeTemplateId !== runtimeTemplateId.trim()) {
    throw new Error(`${label}: 缺少合法 templateId（字符串或可派生 templateSourceId/templateIndex 的描述符）`);
  }

  const normalizedSlots = rawSlots ? rawSlots.map((s, i) => normalizeDescriptorSlot(s, i)) : [];
  const gameId = typeof raw.gameId === 'string' ? raw.gameId
    : (isPlainObject(raw.metadata) && typeof raw.metadata.gameId === 'string' ? raw.metadata.gameId : undefined);
  const flags = Number.isInteger(raw.flags) ? raw.flags : (Number.isInteger(raw.templateFlags) ? raw.templateFlags : 0);
  const syntheticSlotOffsets = raw.syntheticSlotOffsets === true
    || (isPlainObject(raw.air1) && raw.air1.syntheticSlotOffsets === true)
    || (flags & 0x01) !== 0;

  return {
    runtimeTemplateId,
    gameId,
    templateIndex: Number.isInteger(raw.templateIndex) ? raw.templateIndex : null,
    templateSourceId: typeof raw.templateSourceId === 'string' ? raw.templateSourceId : null,
    variantKey: typeof raw.variantKey === 'string' ? raw.variantKey : null,
    componentShapeKey: typeof raw.componentShapeKey === 'string' ? raw.componentShapeKey
      : (typeof raw.componentShapeKey === 'number' ? String(raw.componentShapeKey) : null),
    tagShapeKey: typeof raw.tagShapeKey === 'string' ? raw.tagShapeKey : null,
    skeletonKey: typeof raw.skeletonKey === 'string' ? raw.skeletonKey : null,
    nodeCount: Number.isInteger(raw.nodeCount) ? raw.nodeCount : (Number.isInteger(raw.skeletonElementCount) ? raw.skeletonElementCount : null),
    flags,
    defaultBytes: isPlainObject(raw.defaultBytes) ? raw.defaultBytes : null,
    states: Array.isArray(raw.states) ? raw.states : [],
    bridgeOptions: isPlainObject(raw.bridgeOptions) ? raw.bridgeOptions : null,
    syntheticSlotOffsets,
    slots: normalizedSlots,
    slotsProvided: rawSlots !== null,
    m0aSlotCounts: isPlainObject(raw.m0aSlotCounts) ? raw.m0aSlotCounts : (isPlainObject(raw.slotCounts) ? raw.slotCounts : null),
    externalDeps: isPlainObject(raw.externalDeps) ? raw.externalDeps : null,
    variationEvidence: Array.isArray(raw.variationEvidence) ? raw.variationEvidence : null,
    sourceLabel: sourceLabel || 'input.templates',
  };
}

function isTemplateLike(value) {
  if (!isPlainObject(value)) return false;
  if (Array.isArray(value.slots) || Array.isArray(value.descriptors) || isPlainObject(value.slots)) return true;
  if (value.templateSourceId !== undefined || value.templateKeyU32 !== undefined) return true;
  if (typeof value.templateId === 'number') return true;
  if (typeof value.templateId === 'string' && Array.isArray(value.fields) && Array.isArray(value.slots)) return true;
  return false;
}

function toTemplateList(value, label, inheritedGameId) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) {
    return value.flatMap((item) => toTemplateList(item, label, inheritedGameId));
  }
  if (isTemplateLike(value)) {
    const withGame = inheritedGameId !== undefined && value.gameId === undefined ? { ...value, gameId: inheritedGameId } : value;
    return [normalizeTemplateRecord(withGame, label, label)];
  }
  if (isPlainObject(value)) {
    if (Array.isArray(value.descriptors) && value.descriptors.length > 0 && isTemplateLike(value.descriptors[0])) {
      return toTemplateList(value.descriptors, `${label}.descriptors`, inheritedGameId);
    }
    if (value.templates !== undefined) {
      const nextGameId = typeof value.gameId === 'string' ? value.gameId : inheritedGameId;
      return toTemplateList(value.templates, `${label}.templates`, nextGameId);
    }
    const keys = Object.keys(value).sort(compareCodeUnit);
    const out = [];
    for (const key of keys) {
      const item = value[key];
      const keyGameId = KNOWN_GAME_IDS.includes(key) ? key : inheritedGameId;
      if (Array.isArray(item)) {
        out.push(...toTemplateList(item, label, keyGameId));
      } else if (isPlainObject(item)) {
        if (Array.isArray(item.slots) || Array.isArray(item.descriptors)) {
          out.push(...toTemplateList({ ...item, gameId: item.gameId || keyGameId }, label, keyGameId));
        } else if (item.templateId !== undefined || item.templateSourceId !== undefined || item.runtimeTemplateId !== undefined) {
          if (typeof item.templateId === 'string') {
            const t = normalizeTemplateRecord({ ...item, gameId: item.gameId || keyGameId }, label, label);
            out.push(t);
          } else {
            out.push(...toTemplateList({ ...item, gameId: item.gameId || keyGameId }, label, keyGameId));
          }
        } else if (item.templates !== undefined || item.descriptors !== undefined) {
          out.push(...toTemplateList(item, label, keyGameId));
        }
      }
    }
    return out;
  }
  throw new TypeError(`${label} 不是可识别的模板描述符集合`);
}

function extractM0aTemplates(m0a, label) {
  if (m0a === undefined || m0a === null) return { templates: [], games: [] };
  const out = [];
  const gameIds = new Set();
  const visitGame = (game, gameHint) => {
    if (!isPlainObject(game)) return;
    const gid = typeof game.id === 'string' ? game.id : (typeof game.gameId === 'string' ? game.gameId : gameHint);
    if (gid) gameIds.add(gid);
    const lists = [];
    if (Array.isArray(game.topTemplates)) lists.push(game.topTemplates);
    if (Array.isArray(game.childTemplates)) lists.push(game.childTemplates);
    for (const list of lists) {
      for (const t of list) {
        if (!isPlainObject(t) || !isNonEmptyTrimmed(t.templateSourceId)) continue;
        out.push(normalizeTemplateRecord({
          ...t,
          gameId: t.gameId || gid,
          templateId: deriveM0aTemplateId(t.templateSourceId, t.variantKey),
          slots: Array.isArray(t.slots) ? t.slots : [],
        }, `${label}.topTemplates`, 'm0a'));
      }
    }
  };

  if (isPlainObject(m0a) && Array.isArray(m0a.games)) {
    for (const game of m0a.games) visitGame(game);
  } else if (Array.isArray(m0a)) {
    for (const game of m0a) {
      if (isPlainObject(game) && (Array.isArray(game.topTemplates) || game.id || game.gameId)) visitGame(game);
      else if (isPlainObject(game) && isNonEmptyTrimmed(game.templateSourceId)) {
        const gid = game.gameId || game.game;
        if (gid) gameIds.add(gid);
        out.push(normalizeTemplateRecord({
          ...game,
          templateId: deriveM0aTemplateId(game.templateSourceId, game.variantKey),
          slots: Array.isArray(game.slots) ? game.slots : [],
        }, `${label}`, 'm0a'));
      }
    }
  } else if (isPlainObject(m0a)) {
    for (const key of Object.keys(m0a).sort(compareCodeUnit)) {
      visitGame(m0a[key], key);
    }
  }
  return { templates: out, games: Array.from(gameIds).sort(compareCodeUnit) };
}

function deriveM0aTemplateId(templateSourceId, variantKey) {
  return isNonEmptyTrimmed(variantKey) ? `m0a:${templateSourceId}#${variantKey}` : `m0a:${templateSourceId}`;
}

function extractM0bSignals(m0bReports) {
  const byShape = new Map();
  if (!Array.isArray(m0bReports)) return byShape;
  for (const report of m0bReports) {
    if (!isPlainObject(report) || !isPlainObject(report.attribution)) continue;
    const groups = report.attribution.templateGroups;
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!isPlainObject(group) || typeof group.componentShapeKey !== 'string') continue;
      const prev = byShape.get(group.componentShapeKey) || { runtimeNodes: 0, runtimeInstances: 0, gameIds: [] };
      prev.runtimeNodes += Number(group.runtimeNodes) || 0;
      prev.runtimeInstances += Number(group.runtimeInstances) || 0;
      if (typeof report.game === 'string' && !prev.gameIds.includes(report.game)) prev.gameIds.push(report.game);
      byShape.set(group.componentShapeKey, prev);
    }
  }
  return byShape;
}

function buildTemplateIndex(input) {
  const records = [];
  const addList = (value, label) => {
    for (const t of toTemplateList(value, label)) records.push({ ...t, originLabel: label });
  };
  addList(input.templates, 'input.templates');
  addList(input.templateDescriptors, 'input.templateDescriptors');
  addList(input.descriptors, 'input.descriptors');

  if (input.air1Manifest !== undefined && input.air1Manifest !== null) {
    addList(input.air1Manifest, 'input.air1Manifest');
  }
  if (input.air1Descriptors !== undefined && input.air1Descriptors !== null) {
    addList(input.air1Descriptors, 'input.air1Descriptors');
  }

  const m0aExtracted = extractM0aTemplates(input.m0aReport, 'input.m0aReport');
  if (input.manifest !== undefined && input.manifest !== null) {
    const manifest = input.manifest;
    if (isPlainObject(manifest) && Array.isArray(manifest.games) && manifest.games.some((g) => isPlainObject(g) && Array.isArray(g.templates) && g.templates.some((t) => isPlainObject(t) && (t.templateSourceId !== undefined || Array.isArray(t.slots))))) {
      const binaryDescriptors = input.templateDescriptors !== undefined ? toTemplateList(input.templateDescriptors, 'input.templateDescriptors') : [];
      for (const game of manifest.games.slice().sort((a, b) => compareCodeUnit(String(a && (a.gameId || a.id) || ''), String(b && (b.gameId || b.id) || '')))) {
        if (!isPlainObject(game) || !Array.isArray(game.templates)) continue;
        const gameId = game.gameId || game.id;
        const m0aGame = isPlainObject(input.m0aReport) && Array.isArray(input.m0aReport.games)
          ? input.m0aReport.games.slice().sort((a, b) => compareCodeUnit(String(a && (a.id || a.gameId) || ''), String(b && (b.id || b.gameId) || ''))).find((g) => isPlainObject(g) && (g.id === gameId || g.gameId === gameId))
          : null;
        const enriched = game.templates.slice().sort((a, b) => compareCodeUnit(String(a && a.templateSourceId || ''), String(b && b.templateSourceId || '')) || compareCodeUnit(String(a && a.variantKey || ''), String(b && b.variantKey || ''))).map((t) => {
          const m0aTpl = m0aGame && Array.isArray(m0aGame.topTemplates)
            ? m0aGame.topTemplates.slice().sort((a, b) => compareCodeUnit(String(a && a.templateSourceId || ''), String(b && b.templateSourceId || ''))).find((x) => isPlainObject(x) && x.templateSourceId === t.templateSourceId)
            : null;
          const hasOwnEvidence = Array.isArray(t.variationEvidence) && t.variationEvidence.length > 0;
          const mergedT = !hasOwnEvidence && m0aTpl && Array.isArray(m0aTpl.variationEvidence)
            ? { ...t, variationEvidence: m0aTpl.variationEvidence }
            : t;
          return enrichManifestTemplate(mergedT, gameId, binaryDescriptors, manifest);
        });
        for (const t of enriched) {
          const record = normalizeTemplateRecord(t, 'input.manifest.templates', 'input.manifest.templates');
          records.push({ ...record, originLabel: 'input.manifest.templates' });
        }
      }
    } else {
      addList(manifest, 'input.manifest');
    }
  }

  const canonicalRecord = (record) => JSON.stringify([
    record.slotsProvided ? 1 : 0,
    record.slots.map((s) => [s.name, s.type, s.targetType, s.byteOffset, s.slotFlags, s.localIndex]),
    record.gameId || '',
    record.syntheticSlotOffsets ? 1 : 0,
    record.componentShapeKey || '',
    record.templateSourceId || '',
    record.variantKey || '',
  ]);
  const manifestRuntimeIds = new Set(records.filter((r) => r.originLabel === 'input.manifest.templates').map((r) => r.runtimeTemplateId));
  const byRuntimeId = new Map();
  const groupedByRuntimeId = new Map();
  for (const record of records) {
    if (manifestRuntimeIds.has(record.runtimeTemplateId) && record.originLabel !== 'input.manifest.templates') continue;
    if (!groupedByRuntimeId.has(record.runtimeTemplateId)) groupedByRuntimeId.set(record.runtimeTemplateId, []);
    groupedByRuntimeId.get(record.runtimeTemplateId).push(record);
  }
  const sortedRuntimeIds = Array.from(groupedByRuntimeId.keys()).sort(compareCodeUnit);
  for (const runtimeId of sortedRuntimeIds) {
    const group = groupedByRuntimeId.get(runtimeId).slice().sort((a, b) => compareCodeUnit(canonicalRecord(a), canonicalRecord(b)));
    let merged = { ...group[0], slots: group[0].slots.slice() };
    for (let i = 1; i < group.length; i += 1) {
      const record = group[i];
      const existing = merged;
      const next = { ...existing };
      const bySlotName = new Map(existing.slots.map((s) => [s.name, s]));
      for (const s of record.slots) {
        if (!bySlotName.has(s.name)) {
          next.slots.push(s);
          bySlotName.set(s.name, s);
        } else {
          const cur = bySlotName.get(s.name);
          const patched = { ...cur };
          for (const field of ['m0aSlotType', 'attrName', 'stateIds', 'min', 'max']) {
            if ((patched[field] === undefined || patched[field] === null) && s[field] !== undefined && s[field] !== null) {
              patched[field] = s[field];
            }
          }
          bySlotName.set(s.name, patched);
        }
      }
      next.slots = Array.from(bySlotName.values());
      if (!existing.slotsProvided && record.slotsProvided) next.slotsProvided = true;
      for (const field of ['gameId', 'templateSourceId', 'variantKey', 'componentShapeKey', 'tagShapeKey', 'skeletonKey', 'm0aSlotCounts', 'externalDeps', 'variationEvidence', 'defaultBytes', 'states', 'bridgeOptions']) {
        if (next[field] === undefined || next[field] === null) next[field] = record[field];
      }
      if (record.syntheticSlotOffsets) next.syntheticSlotOffsets = true;
      merged = next;
    }
    merged.sourceLabel = 'template-index';
    byRuntimeId.set(runtimeId, merged);
  }

  const byKey = new Map();
  for (const record of byRuntimeId.values()) {
    record.slots.sort((a, b) => compareCodeUnit(a.name, b.name) || (a.localIndex || 0) - (b.localIndex || 0));
    const keys = new Set([record.runtimeTemplateId]);
    if (record.templateSourceId) {
      keys.add(record.templateSourceId);
      if (record.variantKey) {
        keys.add(`${record.templateSourceId}#${record.variantKey}`);
        keys.add(deriveRuntimeTemplateId({ ...record, namespace: 'air1' }));
        keys.add(deriveRuntimeTemplateId({ ...record, namespace: 'air1' }).replace(/^air1:/, ''));
      }
    }
    if (Number.isInteger(record.templateIndex)) {
      keys.add(`#${record.templateIndex}`);
      keys.add(`index:${record.templateIndex}`);
      if (record.gameId) keys.add(`${record.gameId}#${record.templateIndex}`);
    }
    if (typeof record.componentShapeKey === 'string' && record.componentShapeKey) {
      keys.add(record.componentShapeKey);
      keys.add(`shape:${record.componentShapeKey}`);
    }
    for (const key of keys) {
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(record);
    }
  }

  const m0bByShape = extractM0bSignals(Array.isArray(input.m0bReports) ? input.m0bReports.slice().sort((a, b) => compareCodeUnit(JSON.stringify(a), JSON.stringify(b))) : input.m0bReports);
  for (const record of byRuntimeId.values()) {
    if (record.componentShapeKey && m0bByShape.has(record.componentShapeKey)) {
      record.m0bRuntimeNodes = m0bByShape.get(record.componentShapeKey).runtimeNodes;
      record.m0bRuntimeInstances = m0bByShape.get(record.componentShapeKey).runtimeInstances;
    }
  }

  return { byRuntimeId, byKey, allRecords: Array.from(byRuntimeId.values()), m0aGames: m0aExtracted.games.slice().sort(compareCodeUnit), m0bByShape };
}

function bridgeSlotKindName(descSlot) {
  if (descSlot.domKindHint) return descSlot.domKindHint;
  if (descSlot.type && SLOT_TYPES.includes(descSlot.type)) return descSlot.type;
  const rawKind = descSlot.rawTypeName || descSlot.type;
  if (typeof rawKind === 'string' && rawKind.trim() !== '') return rawKind.toLowerCase();
  return null;
}

function analyzeBridgeSlotMapping(record, options = {}) {
  const descSlots = Array.isArray(record && record.slots) ? record.slots : [];
  const bridgeOpts = {
    ...((record && record.bridgeOptions) || {}),
    ...(isPlainObject(options.air1BridgeOptions) ? options.air1BridgeOptions : {}),
  };
  if (bridgeOpts.contentFieldByteOffset !== undefined && bridgeOpts.contentByteOffset !== undefined
    && bridgeOpts.contentFieldByteOffset !== bridgeOpts.contentByteOffset) {
    throw new TypeError(`air1BridgeOptions.contentFieldByteOffset (${String(bridgeOpts.contentFieldByteOffset)}) 与 contentByteOffset (${String(bridgeOpts.contentByteOffset)}) 不一致，bridge adaptAir1TemplateForRuntime 会抛 RangeError`);
  }
  const infos = descSlots.map((s, index) => {
    const rawByteOffset = s.byteOffset !== null && s.byteOffset !== undefined ? s.byteOffset : s.rawByteOffset;
    const slotFlags = s.slotFlags !== null && s.slotFlags !== undefined ? s.slotFlags : 0;
    return {
      descSlot: s,
      localIndex: Number.isInteger(s.localIndex) ? s.localIndex : index,
      type: bridgeSlotKindName(s),
      targetTypeCode: s.targetTypeCode !== undefined ? s.targetTypeCode : null,
      poolKey: s.poolKey || null,
      byteOffset: rawByteOffset !== undefined ? rawByteOffset : null,
      slotFlags,
      iso: s.intrinsicWidthIsolation !== undefined && s.intrinsicWidthIsolation !== null
        ? Boolean(s.intrinsicWidthIsolation)
        : (slotFlags & INTRINSIC_WIDTH_ISOLATION_FLAG) !== 0,
    };
  });

  const resultByName = new Map();
  const resultBySlot = new Map();
  const visCandidates = infos
    .filter((x) => x.type === 'visibility' && x.targetTypeCode === 4 && x.byteOffset !== null && Number.isInteger(x.byteOffset) && x.byteOffset >= 0 && x.byteOffset % 2 === 0)
    .map((x) => x.byteOffset)
    .sort((a, b) => (a === 0 ? -1 : b === 0 ? 1 : a - b));
  let visibleFieldOffset = bridgeOpts.visibleFieldOffset !== undefined
    ? bridgeOpts.visibleFieldOffset
    : (visCandidates.length > 0 ? visCandidates[0] : 0);

  const nonVisU16Spans = infos
    .filter((x) => x.type !== 'visibility' && x.poolKey === 'u16' && x.byteOffset !== null && Number.isInteger(x.byteOffset))
    .map((x) => [x.byteOffset, x.byteOffset + 2]);
  const overlapsNonVis = (off) => nonVisU16Spans.some(([a, b]) => off < b && off + 2 > a);
  if (Number.isInteger(visibleFieldOffset) && overlapsNonVis(visibleFieldOffset)) {
    let candidate = 0;
    while (overlapsNonVis(candidate)) candidate += 2;
    visibleFieldOffset = candidate;
  }

  const defaultBytes = record && record.defaultBytes;
  const initialU32PoolByteLength = defaultBytes && (Array.isArray(defaultBytes.u32) || ArrayBuffer.isView(defaultBytes.u32))
    ? defaultBytes.u32.length * 4
    : 0;
  const nonTextU32Spans = infos
    .filter((x) => (x.type === 'state' || x.type === 'image') && x.poolKey === 'u32' && x.byteOffset !== null && Number.isInteger(x.byteOffset))
    .map((x) => [x.byteOffset, x.byteOffset + 4]);
  const overlapsNonTextU32 = (o) => nonTextU32Spans.some(([a, b]) => o < b && o + 4 > a);
  const claimedContentOffsets = new Set();
  const resolvedTextContentOffsets = new Map();
  let nextExtensionU32 = align4(initialU32PoolByteLength);
  const allocateAppendedU32 = () => {
    const off = nextExtensionU32;
    nextExtensionU32 += 4;
    return off;
  };
  const initialF32PoolByteLength = defaultBytes && (Array.isArray(defaultBytes.f32) || ArrayBuffer.isView(defaultBytes.f32))
    ? defaultBytes.f32.length * 4
    : 0;
  let nextDerivedF32 = align4(Math.max(
    initialF32PoolByteLength,
    infos.reduce((acc, x) => Math.max(acc, x.poolKey === 'f32' && Number.isInteger(x.byteOffset) ? x.byteOffset + 4 : 0), 0),
  ));
  const allocateDerivedF32 = () => {
    const off = nextDerivedF32;
    nextDerivedF32 += 4;
    return off;
  };

  const validTypes = new Set(['text', 'image', 'progress', 'state', 'visibility']);
  for (const info of infos) {
    const s = info.descSlot;
    const name = s.name;
    const fail = (reasonCode, reason) => {
      const entry = { mapped: false, reasonCode, reason, type: info.type };
      resultBySlot.set(s, entry);
      if (!resultByName.has(name)) resultByName.set(name, entry);
    };

    if (!info.type || !validTypes.has(info.type)) {
      fail('unsupported-slot-kind', `bridge 槽类型 '${String(info.type)}' 不属于 AIR1_SLOT_EXPECTED_TARGET 五种 IR 槽类型，slotMap 不包含该槽`);
      continue;
    }
    if (info.type !== 'text' && info.iso) {
      fail('intrinsic-width-isolation-non-text', `非文本槽 '${name}' 设置了 intrinsicWidthIsolation（slotFlags bit0=1），bridge 按 intrinsic-width-isolation-non-text 从 runtime slotMap 剔除`);
      continue;
    }
    if (info.byteOffset === null || !Number.isInteger(info.byteOffset) || info.byteOffset < 0) {
      fail('invalid-byte-offset', `槽 '${name}' byteOffset=${String(info.byteOffset)} 缺失或非非负整数，bridge 按 invalid-byte-offset 从 runtime slotMap 剔除`);
      continue;
    }

    if (info.type === 'text') {
      let widthOffset = null;
      if (info.targetTypeCode === 1 || info.poolKey === 'f32') {
        widthOffset = info.byteOffset;
      } else {
        const explicitWidth = s.widthByteOffset !== undefined
          ? s.widthByteOffset
          : bridgeOpts.textWidthFieldByteOffset;
        if (explicitWidth !== undefined && explicitWidth !== null) {
          widthOffset = explicitWidth;
        } else if (bridgeOpts.synthesizeTextWidthFields !== false) {
          widthOffset = allocateDerivedF32();
        }
      }
      if (widthOffset === null || widthOffset === undefined) {
        fail('text-f32-width-offset-missing', `文本槽 '${name}' 无 f32 宽度偏移且 bridge 禁止合成宽度字段`);
        continue;
      }
      if (!Number.isInteger(widthOffset) || widthOffset < 0 || widthOffset % 4 !== 0) {
        fail('invalid-text-width-offset', `文本槽 '${name}' f32 宽度偏移 ${String(widthOffset)} 未按 4 字节对齐`);
        continue;
      }
      const contentPolicy = bridgeOpts.contentFieldPolicy === undefined ? 'slot-offset' : bridgeOpts.contentFieldPolicy;
      if (contentPolicy === 'none') {
        fail('text-content-field-unavailable', `文本槽 '${name}' contentFieldPolicy='none' 无法提供 u32 content 字段`);
        continue;
      }
      // air1-runtime-bridge.mjs resolveContentFieldForTextSlot :567-621 的 planner 复刻：
      // 显式 options/slot contentByteOffset 最高优先，冲突时 claimExplicitContentOffset 只发
      // content-offset-explicit-overlap-non-text 类 warning 并仍映射（:550-565），planner 不再
      // 因显式冲突判 content-offset-conflict 剔除；slot-offset 自有冲突走 conflict-fallback 追加，
      // dedicated/dedicated-extension 追加，shared/shared-only 复用已解析首个文本内容字段。
      const optionExplicitContent = bridgeOpts.contentFieldByteOffset !== undefined
        ? bridgeOpts.contentFieldByteOffset
        : bridgeOpts.contentByteOffset;
      const slotExplicitContent = s.contentByteOffset;
      const explicitContent = optionExplicitContent !== undefined ? optionExplicitContent : slotExplicitContent;
      let contentOffset = null;
      if (explicitContent !== undefined) {
        if (!Number.isInteger(explicitContent) || explicitContent < 0 || explicitContent % 4 !== 0) {
          fail('invalid-content-offset', `文本槽 '${name}' 显式 contentByteOffset ${String(explicitContent)} 未按 4 字节对齐，bridge claimExplicitContentOffset 会抛 RangeError`);
          continue;
        }
        if (explicitContent + 4 > nextExtensionU32) nextExtensionU32 = align4(explicitContent + 4);
        contentOffset = explicitContent;
      } else if (contentPolicy === 'slot-offset' && info.poolKey === 'u32') {
        if (info.byteOffset % 4 !== 0) {
          fail('invalid-byte-offset', `u32 文本槽 '${name}' byteOffset ${info.byteOffset} 未按 4 字节对齐`);
          continue;
        }
        if (!overlapsNonTextU32(info.byteOffset) && !claimedContentOffsets.has(info.byteOffset)) {
          contentOffset = info.byteOffset;
        } else {
          contentOffset = allocateAppendedU32();
        }
      } else if (contentPolicy === 'dedicated' || contentPolicy === 'dedicated-extension') {
        contentOffset = allocateAppendedU32();
      } else if (contentPolicy === 'shared' || contentPolicy === 'shared-only') {
        const firstText = infos.find((x) => x.type === 'text' && resolvedTextContentOffsets.has(x.localIndex));
        const firstOff = firstText ? resolvedTextContentOffsets.get(firstText.localIndex) : undefined;
        contentOffset = firstOff !== undefined && firstOff !== null ? firstOff : allocateAppendedU32();
      } else if (contentPolicy === 'slot-offset' || contentPolicy === 'first-fit') {
        let found = null;
        for (let c = 0; c + 4 <= initialU32PoolByteLength; c += 4) {
          if (claimedContentOffsets.has(c) || overlapsNonTextU32(c)) continue;
          found = c;
          break;
        }
        contentOffset = found === null ? allocateAppendedU32() : found;
      } else {
        contentOffset = allocateAppendedU32();
      }
      claimedContentOffsets.add(contentOffset);
      resolvedTextContentOffsets.set(info.localIndex, contentOffset);
      resultBySlot.set(s, { mapped: true, type: 'text', intrinsicWidthIsolation: info.iso });
      if (!resultByName.has(name)) resultByName.set(name, resultBySlot.get(s));
      continue;
    }

    if (info.type === 'progress') {
      if (info.targetTypeCode !== 1 || info.poolKey !== 'f32') {
        fail('slot-target-type-mismatch', `progress 槽 '${name}' targetType=${String(s.targetType)} 不是 bridge 要求的 f32（targetTypeCode=${String(info.targetTypeCode)}）`);
        continue;
      }
      if (info.byteOffset % 4 !== 0) {
        fail('invalid-f32-alignment', `progress 槽 '${name}' byteOffset ${info.byteOffset} 未按 f32 4 字节对齐，bridge addCell 会拒绝`);
        continue;
      }
      resultBySlot.set(s, { mapped: true, type: 'progress' });
      if (!resultByName.has(name)) resultByName.set(name, resultBySlot.get(s));
      continue;
    }
    if (info.type === 'image' || info.type === 'state') {
      if (info.targetTypeCode !== 2 || info.poolKey !== 'u32') {
        fail('slot-target-type-mismatch', `${info.type} 槽 '${name}' targetType=${String(s.targetType)} 不是 bridge 要求的 u32`);
        continue;
      }
      if (info.byteOffset % 4 !== 0) {
        fail('invalid-u32-alignment', `${info.type} 槽 '${name}' byteOffset ${info.byteOffset} 未按 u32 4 字节对齐，bridge addCell 会拒绝`);
        continue;
      }
      resultBySlot.set(s, { mapped: true, type: info.type });
      if (!resultByName.has(name)) resultByName.set(name, resultBySlot.get(s));
      continue;
    }
    if (info.type === 'visibility') {
      if (info.targetTypeCode !== 4 || info.poolKey !== 'u16') {
        fail('slot-target-type-mismatch', `visibility 槽 '${name}' targetType=${String(s.targetType)} 不是 bridge 要求的 u16`);
        continue;
      }
      if (info.byteOffset !== visibleFieldOffset) {
        fail('visibility-non-conventional-u16-offset', `visibility 槽 '${name}' byteOffset=${info.byteOffset} 未绑定 conventional visibleFlag（u16 offset ${visibleFieldOffset}），bridge 会剔除`);
        continue;
      }
      resultBySlot.set(s, {
        mapped: true,
        type: 'visibility',
        visibleFieldOffset,
        bindsConventionalVisibleFlag: true,
      });
      if (!resultByName.has(name)) resultByName.set(name, resultBySlot.get(s));
    }
  }

  return { byName: resultByName, bySlot: resultBySlot, visibleFieldOffset };
}

function inferCompiledIrSlotsFromManifestTemplate(t, manifest) {
  const syn = Array.isArray(t.syntheticSlotOffsets)
    ? t.syntheticSlotOffsets.filter((s) => isPlainObject(s)).slice().sort((a, b) => (a.slotIndex || 0) - (b.slotIndex || 0))
    : [];
  const counts = isPlainObject(t.m0aSlotCounts) ? t.m0aSlotCounts : (isPlainObject(t.slotCounts) ? t.slotCounts : {});
  const defaultOrder = ['TextSlot', 'AttrSlot', 'ClassSlot', 'StyleSlot', 'FragmentSlot'];
  const order = isPlainObject(manifest) && isPlainObject(manifest.syntheticLayoutRule) && Array.isArray(manifest.syntheticLayoutRule.bucketOrder)
    ? manifest.syntheticLayoutRule.bucketOrder
    : defaultOrder;

  const viewOfTarget = { f32: 'f32', float32: 'f32', u32: 'u32', uint32: 'u32', i32: 'u32', int32: 'u32', u16: 'u16', uint16: 'u16', i16: 'u16', int16: 'u16', u8: 'u8', uint8: 'u8' };
  const bpeOfView = { f32: 4, u32: 4, u16: 2, u8: 1 };

  if (syn.length === 0) return [];

  const ranges = {};
  let cursor = 0;
  for (const m of order) {
    const count = Number.isInteger(counts[m]) ? counts[m] : syn.filter((s) => s.m0aSlotType === m).length;
    ranges[m] = [cursor, cursor + count];
    cursor += count;
  }
  for (const s of syn) {
    const m = s.m0aSlotType || 'TextSlot';
    if (!ranges[m]) {
      ranges[m] = [cursor, cursor + 1];
      cursor += 1;
    }
  }

  const maxOwner = syn.reduce((acc, s) => Math.max(acc, Number.isInteger(s.ownerNodeLocalIndex) ? s.ownerNodeLocalIndex : 0), 0);
  let matchedPre = null;
  const preTotalUpper = Math.max(maxOwner + 64, cursor * 2, 64);
  for (let nt = Math.max(1, maxOwner + 1); nt <= preTotalUpper && !matchedPre; nt += 1) {
    const pre = [];
    for (const m of Object.keys(ranges)) {
      const [a, b] = ranges[m];
      for (let i = a; i < b; i += 1) pre.push({ m, i, owner: i % nt });
    }
    pre.sort((x, y) => (x.owner - y.owner) || (x.i - y.i));
    if (pre.length === syn.length && pre.every((p, idx) => p.m === (syn[idx].m0aSlotType || 'TextSlot'))) {
      matchedPre = pre;
    }
  }

  const cursors = { f32: 0, u32: 0, u16: 0, u8: 0 };
  const nameCounters = new Map();
  return syn.map((s, index) => {
    const m0aSlotType = s.m0aSlotType || 'TextSlot';
    const range = ranges[m0aSlotType] || [0, 1];
    const k = matchedPre ? Math.max(0, matchedPre[index].i - range[0]) : index;
    const evList = Array.isArray(t.variationEvidence) ? t.variationEvidence.filter((e) => e && e.slotType === m0aSlotType) : [];
    const ev = evList[k] || null;
    const evAttr = ev && typeof ev.attrName === 'string' && /^[A-Za-z_:][A-Za-z0-9_:.-]*$/.test(ev.attrName) ? ev.attrName : null;
    const attrName = s.attrName || s.attribute || evAttr || null;
    const inferredAttrName = m0aSlotType === 'AttrSlot'
      ? (typeof attrName === 'string' && attrName !== '' ? attrName : (s.kind === 'image' || s.type === 'image' ? 'src' : null))
      : null;
    const hasEvidenceAttr = m0aSlotType === 'AttrSlot' ? Boolean(inferredAttrName) : true;
    const fallbackName = m0aSlotType === 'AttrSlot'
      ? (inferredAttrName ? `AttrSlot_${inferredAttrName}_${k}` : `AttrSlot_${k}`)
      : `${m0aSlotType}_${k}`;
    const seenCount = nameCounters.get(fallbackName) || 0;
    nameCounters.set(fallbackName, seenCount + 1);
    const name = seenCount === 0 ? fallbackName : `${fallbackName}__${seenCount}`;

    const targetType = s.targetType || ({ StyleSlot: 'f32', FragmentSlot: 'u16' }[m0aSlotType] || 'u32');
    const kind = s.kind || (m0aSlotType === 'AttrSlot' ? (inferredAttrName === 'src' ? 'image' : 'state') : ({ TextSlot: 'text', ClassSlot: 'state', StyleSlot: 'progress', FragmentSlot: 'visibility' }[m0aSlotType] || 'text'));
    const view = viewOfTarget[String(targetType).toLowerCase()] || 'u32';
    const bpe = bpeOfView[view] || 4;
    const byteOffset = Number.isInteger(s.byteOffset) ? s.byteOffset : (cursors[view] + bpe - 1) - ((cursors[view] + bpe - 1) % bpe);
    cursors[view] = Math.max(cursors[view], byteOffset + bpe);

    return {
      name,
      syntheticNameUncertain: !hasEvidenceAttr,
      type: kind,
      targetType,
      byteOffset,
      slotFlags: Number.isInteger(s.slotFlags) ? s.slotFlags : 0,
      intrinsicWidthIsolation: Number.isInteger(s.slotFlags) ? (s.slotFlags & 1) !== 0 : false,
      m0aSlotType,
      ownerNodeLocalIndex: Number.isInteger(s.ownerNodeLocalIndex) ? s.ownerNodeLocalIndex : (matchedPre ? matchedPre[index].owner : 0),
      localIndex: Number.isInteger(s.slotIndex) ? s.slotIndex : index,
      ...(inferredAttrName ? { attrName: inferredAttrName } : {}),
      ...(kind === 'progress' || kind === 'visibility' ? { min: 0, max: 1 } : {}),
    };
  });
}

function enrichManifestTemplate(t, gameId, binaryDescriptors, manifest) {
  const base = { ...t, gameId };
  if (!base.templateId || typeof base.templateId === 'number') {
    base.templateId = deriveRuntimeTemplateId({ ...t, gameId });
  }
  const binary = binaryDescriptors.find((d) => d.runtimeTemplateId === base.templateId)
    || binaryDescriptors.find((d) => d.gameId === gameId && d.templateIndex === t.templateIndex);
  if ((t.m0aSlotCounts || t.slotCounts || Array.isArray(t.syntheticSlotOffsets)) && Array.isArray(t.syntheticSlotOffsets) && t.syntheticSlotOffsets.length > 0) {
    const inferred = inferCompiledIrSlotsFromManifestTemplate(t, manifest);
    base.slots = inferred.map((s, i) => {
      const binSlot = binary && binary.slotsProvided ? binary.slots[i] : null;
      return {
        ...s,
        byteOffset: binSlot && Number.isInteger(binSlot.byteOffset) ? binSlot.byteOffset : s.byteOffset,
        slotFlags: binSlot && Number.isInteger(binSlot.slotFlags) ? binSlot.slotFlags : s.slotFlags,
        intrinsicWidthIsolation: binSlot && typeof binSlot.intrinsicWidthIsolation === 'boolean' ? binSlot.intrinsicWidthIsolation : s.intrinsicWidthIsolation,
      };
    });
    base.slotsProvided = true;
    base.syntheticSlotOffsets = Boolean((manifest && manifest.syntheticSlotOffsets) || t.slotOffsetsMode === 'synthetic-layout-v1' || (binary && binary.syntheticSlotOffsets));
  } else if (binary && binary.slotsProvided) {
    base.slots = binary.slots.slice();
    base.slotsProvided = true;
    base.syntheticSlotOffsets = Boolean((manifest && manifest.syntheticSlotOffsets) || t.slotOffsetsMode === 'synthetic-layout-v1' || binary.syntheticSlotOffsets);
  } else if (t.m0aSlotCounts || t.slotCounts) {
    const counts = isPlainObject(t.m0aSlotCounts) ? t.m0aSlotCounts : t.slotCounts;
    const total = Object.values(counts).reduce((acc, n) => acc + (Number.isInteger(n) ? n : 0), 0);
    const order = ['TextSlot', 'AttrSlot', 'ClassSlot', 'StyleSlot', 'FragmentSlot'];
    const synFallback = [];
    const cursors = { u32: 0, f32: 0, u16: 0 };
    for (const m of order) {
      const count = Number.isInteger(counts[m]) ? counts[m] : 0;
      for (let k = 0; k < count; k += 1) {
        const kind = m === 'TextSlot' ? 'text' : (m === 'StyleSlot' ? 'progress' : (m === 'FragmentSlot' ? 'visibility' : 'state'));
        const targetType = kind === 'progress' ? 'f32' : (kind === 'visibility' ? 'u16' : 'u32');
        const pool = targetType === 'f32' ? 'f32' : (targetType === 'u16' ? 'u16' : 'u32');
        const bpe = targetType === 'f32' || targetType === 'u32' ? 4 : 2;
        const byteOffset = cursors[pool];
        cursors[pool] += bpe;
        synFallback.push({
          slotIndex: synFallback.length,
          ownerNodeLocalIndex: total > 0 ? synFallback.length % Math.max(1, t.nodeCount || 1) : 0,
          m0aSlotType: m,
          kind,
          targetType,
          byteOffset,
          attrName: null,
        });
      }
    }
    synFallback.sort((a, b) => (a.ownerNodeLocalIndex - b.ownerNodeLocalIndex) || (a.slotIndex - b.slotIndex));
    synFallback.forEach((s, idx) => { s.slotIndex = idx; });
    base.slots = inferCompiledIrSlotsFromManifestTemplate({ ...t, syntheticSlotOffsets: synFallback }, manifest);
    base.slotsProvided = true;
    base.syntheticSlotOffsets = true;
  }
  return base;
}

function resolveTemplateForCandidate(candidate, index) {
  const explicitDescriptor = candidate.templateDescriptor || candidate.template || candidate.descriptor;
  if (isPlainObject(explicitDescriptor)) {
    const normalized = normalizeTemplateRecord(explicitDescriptor, 'candidates[].templateDescriptor', 'candidate');
    index.byRuntimeId.set(normalized.runtimeTemplateId, { ...index.byRuntimeId.get(normalized.runtimeTemplateId), ...normalized });
    return { record: normalized, resolvedBy: 'candidate.templateDescriptor' };
  }

  const explicitTemplateId = candidate.runtimeTemplateId || candidate.templateId || candidate.templateRef || candidate.air1TemplateId;
  const refs = [];
  if (typeof explicitTemplateId === 'string' && explicitTemplateId.trim() !== '') refs.push(explicitTemplateId);
  else if (typeof explicitTemplateId === 'number' && Number.isInteger(explicitTemplateId)) {
    refs.push(`#${explicitTemplateId}`, `index:${explicitTemplateId}`);
  }
  if (typeof candidate.templateSourceId === 'string' && candidate.templateSourceId.trim() !== '') {
    refs.push(candidate.templateSourceId);
    if (typeof candidate.variantKey === 'string' && candidate.variantKey.trim() !== '') {
      refs.unshift(`${candidate.templateSourceId}#${candidate.variantKey}`);
    }
  }
  if (isNonEmptyTrimmed(candidate.componentShapeKey)) refs.push(`shape:${candidate.componentShapeKey}`, candidate.componentShapeKey);
  if (Number.isInteger(candidate.templateIndex)) {
    refs.push(`index:${candidate.templateIndex}`);
    if (candidate.gameId) refs.push(`${candidate.gameId}#${candidate.templateIndex}`);
  }

  const matches = [];
  const seenMatches = new Set();
  for (const ref of refs) {
    const found = index.byKey.get(ref) || (index.byRuntimeId.has(ref) ? [index.byRuntimeId.get(ref)] : []);
    const candidateMatches = candidate.gameId
      ? found.filter((r) => !r.gameId || r.gameId === candidate.gameId)
      : found;
    for (const r of candidateMatches) {
      if (!seenMatches.has(r.runtimeTemplateId)) {
        seenMatches.add(r.runtimeTemplateId);
        matches.push(r);
      }
    }
    if (matches.length > 0) {
      if (matches.length > 1) {
        const gameMatches = candidate.gameId ? matches.filter((m) => m.gameId === candidate.gameId) : [];
        if (gameMatches.length === 1) return { record: gameMatches[0], resolvedBy: `ref:${ref}` };
        matches.sort(compareByKey((r) => r.runtimeTemplateId));
        return { record: matches[0], resolvedBy: `ref:${ref}`, ambiguous: matches.map((m) => m.runtimeTemplateId) };
      }
      return { record: matches[0], resolvedBy: `ref:${ref}` };
    }
  }

  if (typeof explicitTemplateId === 'string' && isNonEmptyTrimmed(explicitTemplateId)) {
    return {
      record: {
        runtimeTemplateId: explicitTemplateId,
        gameId: candidate.gameId,
        slots: [],
        slotsProvided: false,
        syntheticSlotOffsets: false,
        sourceLabel: 'candidate.templateId-only',
      },
      resolvedBy: 'unresolved-template-id',
    };
  }
  return { record: null, resolvedBy: 'none' };
}

function mergeDefined(base, override) {
  const out = { ...base };
  if (isPlainObject(override)) {
    for (const key of Object.keys(override)) {
      if (override[key] !== undefined) out[key] = override[key];
    }
  }
  return out;
}

function resolveDomKindForSlot(descSlot, requestInfo) {
  const effectiveType = descSlot.type;
  const requestObj = isPlainObject(requestInfo) ? requestInfo : {};
  const requested = requestObj.domKind !== undefined ? requestObj.domKind : requestObj.writeKind;
  const compatible = effectiveType === null || effectiveType === undefined
    ? WRITE_KINDS.filter((k) => k !== 'innerHTML' && k !== 'scroll')
    : (COMPATIBLE_DOM_KINDS[effectiveType] || []);
  if (effectiveType === 'image') {
    return { domKind: null, error: `image 槽被 M154 src/opt-in/config.mjs validateSlotSpec 拒绝（ENGINE_SLOT_TYPES 仅 ${ENGINE_SLOT_TYPES.join('|')}，opt-in manager 无 image updater），不写入 config.slots，保留 L3 降级` };
  }

  if (requested !== undefined) {
    return checkDomKindCompatibility(effectiveType, requested, mergeDefined(descSlot, requestObj));
  }

  if (descSlot.domKindHint) {
    return checkDomKindCompatibility(effectiveType, descSlot.domKindHint, mergeDefined(descSlot, requestObj));
  }

  if (requestObj.attrName !== undefined) {
    return checkDomKindCompatibility(effectiveType, 'attr', mergeDefined(descSlot, requestObj));
  }
  if (requestObj.prop !== undefined) {
    return checkDomKindCompatibility(effectiveType, 'style', mergeDefined(descSlot, requestObj));
  }

  if (effectiveType === 'progress' && descSlot.m0aSlotType === 'StyleSlot' && (descSlot.prop || requestObj.prop || descSlot.property)) {
    return checkDomKindCompatibility(effectiveType, 'style', mergeDefined(descSlot, requestObj));
  }

  const preferred = PREFERRED_DOM_KIND[effectiveType];
  if (preferred && compatible.includes(preferred)) return { domKind: preferred };
  return { domKind: null, error: `slot 类型 '${String(descSlot.type || descSlot.domKindHint || 'unknown')}' 不被 validateSlotSpec / planner 支持` };
}

function checkDomKindCompatibility(type, domKind, fields) {
  if (!WRITE_KINDS.includes(domKind)) {
    return { domKind: null, error: `domKind '${String(domKind)}' 不在 validateSlotSpec 支持的 WRITE_KINDS 内` };
  }
  if (domKind === 'innerHTML' || domKind === 'scroll') {
    return { domKind: null, error: `domKind '${domKind}' 被 validateSlotSpec 明确拒绝（不是 slot kind）` };
  }
  if (type !== null && type !== undefined) {
    const compatible = COMPATIBLE_DOM_KINDS[type] || [];
    if (!compatible.includes(domKind)) {
      return { domKind: null, error: `type '${type}' 与 domKind '${domKind}' 不兼容（兼容列表: ${compatible.join('|') || '无'}）` };
    }
  }
  if (domKind === 'attr') {
    const attrName = fields.attrName || fields.attribute || (typeof fields.name === 'string' && fields.domKindHint === 'attr' ? fields.name : undefined) || fields.property;
    if (!isNonEmptyTrimmed(attrName)) {
      return { domKind: null, error: `domKind 'attr' 缺少合法 attrName 或 property` };
    }
  }
  if (domKind === 'style') {
    const prop = fields.prop || fields.property || (fields.domKindHint === 'style' ? fields.name : undefined);
    if (!isNonEmptyTrimmed(prop)) {
      return { domKind: null, error: `domKind 'style' 缺少合法 prop 或 property` };
    }
  }
  return {
    domKind,
    attrName: domKind === 'attr' ? (fields.attrName || fields.attribute || (fields.domKindHint === 'attr' ? fields.name : undefined) || fields.property) : undefined,
    prop: domKind === 'style' ? (fields.prop || fields.property || (fields.domKindHint === 'style' ? fields.name : undefined)) : undefined,
  };
}

function buildSlotSpecFromDescriptor(descSlot, requestInfo) {
  const dom = resolveDomKindForSlot(descSlot, requestInfo);
  if (!dom.domKind) {
    return { ok: false, code: 'unsupported-slot-kind', reason: dom.error || `槽类型 ${String(descSlot.type)} 不受支持` };
  }

  const spec = { name: descSlot.name };
  if (descSlot.type && SLOT_TYPES.includes(descSlot.type)) spec.type = descSlot.type;
  spec.domKind = dom.domKind;

  if (dom.domKind === 'attr') {
    spec.attrName = dom.attrName;
    if (isPlainObject(requestInfo) && isNonEmptyTrimmed(requestInfo.property)) spec.property = requestInfo.property;
  } else if (dom.domKind === 'style') {
    spec.prop = dom.prop;
    if (isPlainObject(requestInfo) && isNonEmptyTrimmed(requestInfo.property)) spec.property = requestInfo.property;
  }

  const selector = (isPlainObject(requestInfo) && requestInfo.selector !== undefined) ? requestInfo.selector : descSlot.selector;
  if (selector !== undefined) {
    if (!isNonEmptyTrimmed(selector)) return { ok: false, code: 'invalid-slot-field', reason: 'selector 必须是非空且已 trim 的字符串' };
    if (containsWindowsOrUnixAbsolutePath(selector)) return { ok: false, code: 'invalid-slot-field', reason: 'selector 含绝对路径样式文本，拒绝写入 config.slots' };
    spec.selector = selector;
  }
  const target = isPlainObject(requestInfo) && requestInfo.target !== undefined ? requestInfo.target : undefined;
  if (target !== undefined) {
    if (!isNonEmptyTrimmed(target)) return { ok: false, code: 'invalid-slot-field', reason: 'target 必须是非空字符串' };
    if (containsWindowsOrUnixAbsolutePath(target)) return { ok: false, code: 'invalid-slot-field', reason: 'target 含绝对路径样式文本，拒绝写入 config.slots' };
    spec.target = target;
  }

  const indexValue = isPlainObject(requestInfo) && requestInfo.index !== undefined ? requestInfo.index : undefined;
  if (indexValue !== undefined) {
    if (!Number.isInteger(indexValue) || indexValue < 0) return { ok: false, code: 'invalid-slot-field', reason: 'index 必须是非负整数' };
    spec.index = indexValue;
  }

  if (isPlainObject(requestInfo) && requestInfo.fixedWidth !== undefined) {
    if (typeof requestInfo.fixedWidth !== 'boolean') return { ok: false, code: 'invalid-slot-field', reason: 'fixedWidth 必须是 boolean' };
    spec.fixedWidth = requestInfo.fixedWidth;
  }

  const widthValue = isPlainObject(requestInfo) && requestInfo.width !== undefined ? requestInfo.width : undefined;
  if (widthValue !== undefined) {
    if (typeof widthValue !== 'number' || !Number.isFinite(widthValue) || widthValue <= 0) {
      return { ok: false, code: 'invalid-slot-field', reason: 'width 必须是 > 0 的有限数' };
    }
    spec.width = widthValue;
  }

  const minValue = isPlainObject(requestInfo) && requestInfo.min !== undefined
    ? requestInfo.min
    : (descSlot.type === 'progress' && descSlot.min !== undefined ? descSlot.min : undefined);
  const maxValue = isPlainObject(requestInfo) && requestInfo.max !== undefined
    ? requestInfo.max
    : (descSlot.type === 'progress' && descSlot.max !== undefined ? descSlot.max : undefined);
  if (minValue !== undefined) {
    if (typeof minValue !== 'number' || !Number.isFinite(minValue) || minValue < 0) return { ok: false, code: 'invalid-slot-field', reason: 'min 必须是 >= 0 的有限数' };
    spec.min = minValue;
  }
  if (maxValue !== undefined) {
    if (typeof maxValue !== 'number' || !Number.isFinite(maxValue) || maxValue < 0) return { ok: false, code: 'invalid-slot-field', reason: 'max 必须是 >= 0 的有限数' };
    spec.max = maxValue;
  }
  if (minValue !== undefined && maxValue !== undefined && maxValue < minValue) {
    return { ok: false, code: 'invalid-slot-field', reason: `min(${minValue}) > max(${maxValue})` };
  }

  const stateMap = (isPlainObject(requestInfo) && requestInfo.stateMap !== undefined) ? requestInfo.stateMap
    : ((isPlainObject(requestInfo) && requestInfo.valueMap !== undefined) ? requestInfo.valueMap
      : (descSlot.stateMap || descSlot.valueMap));
  if (stateMap !== undefined) {
    const normalizedMap = normalizeStateMap(stateMap);
    if (!normalizedMap.ok) return { ok: false, code: 'invalid-slot-field', reason: normalizedMap.reason };
    if (dom.domKind === 'state' || descSlot.type === 'state') spec.stateMap = normalizedMap.value;
    else spec.valueMap = normalizedMap.value;
  } else if (descSlot.type === 'state' && Array.isArray(descSlot.stateIds) && descSlot.stateIds.length > 0) {
    const map = {};
    for (let i = 0; i < descSlot.stateIds.length; i += 1) {
      const entry = descSlot.stateIds[i];
      if (typeof entry === 'number' && Number.isInteger(entry) && entry >= 0 && entry <= 0xffffffff) {
        map[String(i)] = entry;
      }
    }
    if (Object.keys(map).length > 0) spec.stateMap = map;
  }

  for (const key of Object.keys(spec)) {
    if (!SLOT_SPEC_ALLOWED_KEYS.includes(key)) delete spec[key];
  }
  return { ok: true, spec };
}

function normalizeStateMap(map) {
  if (!isPlainObject(map)) return { ok: false, reason: 'stateMap/valueMap 必须是普通对象' };
  const out = {};
  for (const key of Object.keys(map).sort(compareCodeUnit)) {
    const val = map[key];
    const valid = (typeof val === 'number' && Number.isInteger(val) && val >= 0 && val <= 0xffffffff)
      || typeof val === 'string'
      || typeof val === 'boolean';
    if (!valid) {
      return { ok: false, reason: `stateMap['${key}'] 的值必须是非负 u32 整数、字符串或 boolean` };
    }
    setOwnKey(out, key, val);
  }
  return { ok: true, value: out };
}

function normalizeSlotRequests(candidate) {
  const raw = candidate.slots !== undefined ? candidate.slots
    : (candidate.allowedSlots !== undefined ? candidate.allowedSlots
      : (candidate.requestedSlots !== undefined ? candidate.requestedSlots
        : (candidate.writableSlots !== undefined ? candidate.writableSlots : undefined)));
  const auto = candidate.autoSlots !== undefined ? Boolean(candidate.autoSlots) : raw === undefined;
  let rawItems = raw;
  if (raw !== undefined && isPlainObject(raw)) {
    rawItems = Object.keys(raw).sort(compareCodeUnit).map((key) => {
      const val = raw[key];
      return isPlainObject(val) ? (val.name === undefined && val.slotName === undefined && val.slot === undefined ? { ...val, name: key } : val) : val;
    });
  }
  if (rawItems !== undefined && !Array.isArray(rawItems)) {
    throw new TypeError(`候选组件 '${candidate.componentKey}' 的 slots/allowedSlots 必须是数组或槽名映射对象`);
  }

  let autoExclude = [];
  if (candidate.excludeSlots !== undefined) {
    if (!Array.isArray(candidate.excludeSlots)) throw new TypeError(`候选组件 '${candidate.componentKey}' 的 excludeSlots 必须是数组`);
    autoExclude = candidate.excludeSlots.map((x) => (typeof x === 'string' ? x : (isPlainObject(x) ? x.name : ''))).filter((x) => typeof x === 'string' && x !== '');
  }

  if (rawItems === undefined) return { auto, requests: [], invalidRequests: [], excludeSet: new Set(autoExclude) };
  const requests = [];
  const invalidRequests = [];
  const itemsByName = new Map();
  for (const item of rawItems) {
    let name;
    let info = null;
    if (typeof item === 'string') {
      name = item;
    } else if (isPlainObject(item)) {
      info = item;
      name = item.name !== undefined ? item.name : (item.slotName !== undefined ? item.slotName : item.slot);
    } else {
      const bad = { slotName: String(item), reason: 'slot 请求必须是非空字符串或包含 name 的普通对象', reasonCode: 'invalid-slot-request' };
      invalidRequests.push(bad);
      continue;
    }

    if (!isNonEmptyTrimmed(name)) {
      invalidRequests.push({
        slotName: typeof name === 'string' ? name : String(name),
        reason: 'slot 名为空、非字符串或首尾含空白（validateSlotSpec 要求 non-empty trimmed string）',
        reasonCode: 'invalid-slot-name',
      });
      continue;
    }

    if (!itemsByName.has(name)) itemsByName.set(name, []);
    itemsByName.get(name).push(info);
  }

  const sortedNames = Array.from(itemsByName.keys()).sort(compareCodeUnit);
  for (const name of sortedNames) {
    const infos = itemsByName.get(name).slice().sort((a, b) => compareCodeUnit(stableInfoKey(a), stableInfoKey(b)));
    requests.push({ name, info: infos[0], occurrence: 1 });
    for (let k = 1; k < infos.length; k += 1) {
      invalidRequests.push({
        slotName: name,
        reason: `slot '${name}' 在候选请求中重复出现（validateSlotSpec 拒绝重复槽名，已按规范化顺序保留首项）`,
        reasonCode: 'duplicate-requested-slot',
      });
    }
  }
  requests.sort(compareByKey((r) => r.name));
  invalidRequests.sort((a, b) => compareCodeUnit(String(a.slotName), String(b.slotName)) || compareCodeUnit(a.reasonCode, b.reasonCode) || compareCodeUnit(a.reason, b.reason));
  invalidRequests.forEach((item, idx) => { item.ordinal = idx; });
  return { auto, requests, invalidRequests, excludeSet: new Set(autoExclude) };
}

function stableInfoKey(info) {
  if (!isPlainObject(info)) return '';
  try {
    const keys = Object.keys(info).sort(compareCodeUnit);
    return JSON.stringify(keys.map((k) => [k, info[k]]));
  } catch {
    return Object.keys(info).sort(compareCodeUnit).join(',');
  }
}

function hasDynamicClassOrStructure(record, mappedDescSlots, candidate) {
  const reasons = [];
  const explicitDynamicClass = candidate.hasDynamicClass === true
    || candidate.hasComplexSubstructure === true
    || candidate.complexSubstructure === true
    || candidate.dynamicClass === true;
  if (explicitDynamicClass) reasons.push('候选组件显式声明存在动态 class 或复杂子结构');

  const m0aClassCount = record && record.m0aSlotCounts ? Number(record.m0aSlotCounts.ClassSlot || 0) : 0;
  const m0aFragmentCount = record && record.m0aSlotCounts ? Number(record.m0aSlotCounts.FragmentSlot || 0) : 0;
  const m0aStyleCount = record && record.m0aSlotCounts ? Number(record.m0aSlotCounts.StyleSlot || 0) : 0;
  const attrBucketCount = record && record.m0aSlotCounts ? Number(record.m0aSlotCounts.AttrSlot || 0) : 0;

  if (m0aClassCount > 0) reasons.push(`模板 M0a 统计含 ${m0aClassCount} 个 ClassSlot（动态 class 写入）`);
  if (m0aFragmentCount > 0) reasons.push(`模板 M0a 统计含 ${m0aFragmentCount} 个 FragmentSlot（复杂子结构/片段槽）`);
  if (candidate.includeAllM0aBuckets === true && (m0aStyleCount > 0 || attrBucketCount > 0)) {
    reasons.push(`模板含 StyleSlot=${m0aStyleCount}/AttrSlot=${attrBucketCount} 非纯文本桶`);
  }

  for (const slot of mappedDescSlots) {
    if (slot.domKind === 'class' || slot.domKind === 'attr' || slot.domKind === 'style') {
      reasons.push(`目标槽 '${slot.name}' 涉及 ${slot.domKind} 写入，非纯数值/隔离文本写入`);
    }
  }
  return Array.from(new Set(reasons));
}

function evaluateSlotL1(descSlot, spec, requestInfo, componentFixedOuterFrame = false, bridgeMapping = null) {
  const req = isPlainObject(requestInfo) ? requestInfo : {};
  if (!bridgeMapping || !bridgeMapping.mapped) {
    return { l1Eligible: false, reason: `槽 '${descSlot.name}' 未被 AIR1 runtime bridge 映射进 runtime slotMap（${bridgeMapping ? bridgeMapping.reasonCode : 'unknown'}），不可准入 L1` };
  }
  if (descSlot.type === 'text') {
    if (!descSlot.isoFlagBit && descSlot.intrinsicWidthIsolation !== true) {
      return { l1Eligible: false, reason: '文本槽 intrinsicWidthIsolation 未证明（slotFlags bit0 === 0）' };
    }
    if (!descSlot.intrinsicWidthIsolation) {
      return { l1Eligible: false, reason: '文本槽 intrinsicWidthIsolation=false，M20 updateTextSlot 将回退 tier 2' };
    }
    const explicitFixedFrame = componentFixedOuterFrame === true
      || req.fixedOuterFrame === true
      || req.fixedFrame === true
      || descSlot.fixedOuterFrame === true
      || (typeof req.fixedFrameWidth === 'number' && Number.isFinite(req.fixedFrameWidth) && req.fixedFrameWidth > 0);
    if (!explicitFixedFrame) {
      return { l1Eligible: false, reason: '文本槽虽声明 intrinsicWidthIsolation，但组件/槽未显式声明固定外框（fixedOuterFrame/fixedFrameWidth），不直接放行 L1' };
    }
    return { l1Eligible: true, reason: `文本槽 slotFlags bit0=1 且组件显式声明固定外框（targetType=${descSlot.targetType || 'unknown'}）` };
  }

  if (descSlot.type === 'progress') {
    if ((descSlot.slotFlags !== null && descSlot.slotFlags !== undefined && (descSlot.slotFlags & INTRINSIC_WIDTH_ISOLATION_FLAG) !== 0) || descSlot.intrinsicWidthIsolation === true) {
      return { l1Eligible: false, reason: `progress 非文本槽 '${descSlot.name}' 设置了 intrinsicWidthIsolation（slotFlags bit0=1），bridge 会剔除该槽` };
    }
    if (!bridgeMapping || !bridgeMapping.mapped) {
      return { l1Eligible: false, reason: `progress 槽 '${descSlot.name}' 未被 runtime bridge 映射进 slotMap（${bridgeMapping ? bridgeMapping.reasonCode : 'unknown'}），不可 L1` };
    }
    if (descSlot.m0aSlotType && descSlot.m0aSlotType !== 'StyleSlot' && descSlot.m0aSlotType !== 'ProgressSlot') {
      return { l1Eligible: false, reason: `progress 槽来源于 ${descSlot.m0aSlotType} 桶，非明确数值进度槽` };
    }
    if (spec.domKind && spec.domKind !== 'progress') {
      return { l1Eligible: false, reason: `progress 槽 domKind='${spec.domKind}' 非纯 progress 数值写入` };
    }
    if (descSlot.targetType !== 'f32' || (descSlot.targetTypeCode !== 1 && descSlot.targetTypeCode !== null) || (descSlot.poolKey !== 'f32' && descSlot.targetTypeCode !== 1)) {
      return { l1Eligible: false, reason: `progress 槽 targetType=${String(descSlot.targetType)} 不是 M20 bridge 要求的显式 f32` };
    }
    return { l1Eligible: true, reason: 'progress 数值槽目标字段固定（f32 [0,1]、slotFlags bit0=0 且经 bridge 映射验证），无需改变固有宽度结构' };
  }

  if (descSlot.type === 'visibility') {
    if ((descSlot.slotFlags !== null && descSlot.slotFlags !== undefined && (descSlot.slotFlags & INTRINSIC_WIDTH_ISOLATION_FLAG) !== 0) || descSlot.intrinsicWidthIsolation === true) {
      return { l1Eligible: false, reason: `visibility 非文本槽 '${descSlot.name}' 设置了 intrinsicWidthIsolation（slotFlags bit0=1），bridge 会剔除该槽` };
    }
    if (!bridgeMapping || !bridgeMapping.mapped || !bridgeMapping.bindsConventionalVisibleFlag) {
      return { l1Eligible: false, reason: `visibility 槽 '${descSlot.name}' 未绑定 conventional visibleFlag（bridge 映射结果：${bridgeMapping ? bridgeMapping.reasonCode : 'unmapped'}），不可 L1` };
    }
    if (descSlot.targetTypeCode !== 4 && String(descSlot.targetType).toLowerCase() !== 'u16' && String(descSlot.targetType).toLowerCase() !== 'uint16') {
      return { l1Eligible: false, reason: `visibility 槽 targetType=${String(descSlot.targetType)} 不是 bridge 要求的 u16` };
    }
    if (spec.domKind !== 'visibility') {
      return { l1Eligible: false, reason: `visibility 槽 domKind='${spec.domKind}' 非直接 visibleFlag 写入` };
    }
    return { l1Eligible: true, reason: 'visibility 槽 targetType=u16 且唯一绑定 conventional visibleFlag（0/1），字段固定且经 bridge 映射验证' };
  }

  if (spec.domKind === 'class') {
    return { l1Eligible: false, reason: `槽 '${descSlot.name}' 为 class 写入，存在动态样式影响布局风险` };
  }
  return { l1Eligible: false, reason: `槽类型 '${String(descSlot.type || spec.domKind)}' 不属于明确非侵入 L1 数值/隔离文本候选` };
}

function sanitizeComponentExtras(candidate) {
  const out = {};
  if (candidate.fallbackEnabled !== undefined) {
    if (typeof candidate.fallbackEnabled !== 'boolean') throw new TypeError(`候选 '${candidate.componentKey}' fallbackEnabled 必须是 boolean`);
    out.fallbackEnabled = candidate.fallbackEnabled;
  } else {
    out.fallbackEnabled = true;
  }
  if (candidate.knownTemplates !== undefined) {
    out.knownTemplates = sanitizeKnownTemplates(candidate.knownTemplates, candidate.componentKey);
  }
  if (candidate.fragmentSlotName !== undefined) {
    if (!isNonEmptyTrimmed(candidate.fragmentSlotName)) {
      throw new TypeError(`候选 '${candidate.componentKey}' fragmentSlotName 必须是非空且已 trim 的字符串`);
    }
    assertNoAbsolutePathLeak(candidate.fragmentSlotName, `候选 '${candidate.componentKey}' fragmentSlotName`);
    out.fragmentSlotName = candidate.fragmentSlotName;
  }
  return out;
}

function sanitizeKnownTemplates(knownTemplates, componentKey) {
  if (Array.isArray(knownTemplates)) {
    return knownTemplates
      .map((item) => sanitizeKnownTemplateItem(item, `${componentKey}.knownTemplates[]`))
      .filter((x) => x !== null);
  }
  if (isPlainObject(knownTemplates)) {
    const out = {};
    for (const key of Object.keys(knownTemplates).sort(compareCodeUnit)) {
      const item = sanitizeKnownTemplateItem(knownTemplates[key], `${componentKey}.knownTemplates.${key}`);
      if (item !== null) setOwnKey(out, key, item);
    }
    return out;
  }
  throw new TypeError(`候选 '${componentKey}' knownTemplates 必须是数组或普通对象`);
}

function sanitizeKnownTemplateItem(item, label) {
  if (typeof item === 'string') {
    if (item.trim() === '') return null;
    if (item.includes('<')) {
      throw new TypeError(`${label} 为字符串 HTML 时包含不可静态证明安全的标记，planner 仅接受模板 ID 或对象描述（拒绝裸 HTML 字符串）`);
    }
    assertNoAbsolutePathLeak(item.trim(), label);
    return { templateId: item.trim() };
  }
  if (!isPlainObject(item)) return null;
  const out = {};
  for (const key of ['templateId', 'skeletonKey', 'componentShapeKey', 'tagShapeKey', 'shapeKey', 'key', 'keyField']) {
    if (typeof item[key] === 'string' && item[key].trim() !== '') {
      assertNoAbsolutePathLeak(item[key], `${label}.${key}`);
      out[key] = item[key];
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function defaultKnownTemplatesFor(record, runtimeTemplateId) {
  const list = [];
  const addItem = (item) => {
    if (!list.some((x) => JSON.stringify(x) === JSON.stringify(item))) list.push(item);
  };
  if (record && record.componentShapeKey) {
    addItem({
      templateId: runtimeTemplateId,
      componentShapeKey: record.componentShapeKey,
      ...(record.skeletonKey ? { skeletonKey: record.skeletonKey } : {}),
      ...(record.tagShapeKey ? { tagShapeKey: record.tagShapeKey } : {}),
    });
  }
  return list;
}

function sanitizeBudget(rawBudget) {
  if (rawBudget === undefined) return undefined;
  if (!isPlainObject(rawBudget)) throw new TypeError('options.budget / input.budget 必须是普通对象');
  for (const key of Object.keys(rawBudget)) {
    if (!BUDGET_ALLOWED_KEYS.includes(key)) {
      throw new Error(`budget 包含未知字段 '${key}'（validateBudget 仅允许 ${BUDGET_ALLOWED_KEYS.join(', ')}）`);
    }
  }
  const out = {};
  for (const key of BUDGET_ALLOWED_KEYS) {
    if (rawBudget[key] === undefined) continue;
    const value = rawBudget[key];
    if (key === 'maxL3PerWindow') {
      if (!Number.isInteger(value) || value < 0) throw new RangeError(`budget.${key} 必须是非负整数`);
    } else if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new RangeError(`budget.${key} 必须是 > 0 的有限数`);
    }
    out[key] = value;
  }
  return out;
}

function resolveAllowedGames(options, rootInput) {
  const custom = options.allowedGames !== undefined ? options.allowedGames : rootInput.allowedGames;
  if (custom !== undefined) {
    if (!Array.isArray(custom) || custom.length === 0) throw new TypeError('allowedGames 必须是非空数组');
    for (const gid of custom) {
      if (typeof gid !== 'string' || !KNOWN_GAME_IDS.includes(gid)) {
        throw new Error(`allowedGames 包含未知 gameId '${String(gid)}'（仅允许权威 KNOWN_GAME_IDS: ${KNOWN_GAME_IDS.join(', ')}，禁止自造 allowedGames 绕过权威校验）`);
      }
    }
    return Array.from(new Set(custom)).sort(compareCodeUnit);
  }
  return Array.from(KNOWN_GAME_IDS).sort(compareCodeUnit);
}

function isOffShorthand(item) {
  if (item === false || item === 'off') return true;
  return isPlainObject(item)
    && item.mode === 'off'
    && item.templateId === undefined
    && item.templateSourceId === undefined
    && item.templateIndex === undefined
    && item.componentShapeKey === undefined
    && (item.slots === undefined || (Array.isArray(item.slots) && item.slots.length === 0));
}

function extractCandidates(input) {
  const rawCandidates = Array.isArray(input) ? input
    : (isPlainObject(input) ? (input.candidates !== undefined ? input.candidates : (input.components !== undefined ? input.components : undefined)) : undefined);
  if (Array.isArray(rawCandidates)) {
    return rawCandidates.map((item) => {
      if (item === false || item === 'off') throw new TypeError('candidates[] 为 off 简写时请使用 components 对象映射（如 { foo: false }）');
      if (!isPlainObject(item)) throw new TypeError('candidates[] 必须是普通对象');
      const key = item.componentKey !== undefined ? item.componentKey : item.key;
      if (isOffShorthand(item)) {
        return { ...item, componentKey: key, mode: 'off', __offShorthand: true };
      }
      return { ...item, componentKey: key };
    });
  }
  if (isPlainObject(rawCandidates)) {
    return Object.keys(rawCandidates).sort(compareCodeUnit).map((key) => {
      const item = rawCandidates[key];
      if (isOffShorthand(item)) return { componentKey: key, mode: 'off', __offShorthand: true };
      if (!isPlainObject(item)) throw new TypeError(`candidates['${key}'] 必须是普通对象、false 或 'off'`);
      return { componentKey: key, ...item };
    });
  }
  throw new TypeError('planOptInConfig 需要 input.candidates 数组（或 candidates/components 对象映射 / 直接传候选数组）');
}

function recordOrNullTemplateId(candidate, templateIndex) {
  try {
    const r = resolveTemplateForCandidate(candidate, templateIndex);
    return r && r.record && typeof r.record.runtimeTemplateId === 'string' && r.record.runtimeTemplateId.trim() !== ''
      ? r.record.runtimeTemplateId
      : null;
  } catch {
    return null;
  }
}

function buildCandidatePlan(candidate, context) {
  const { options, rootInput, allowedGames, templateIndex, gameId, warnings } = context;
  const componentKey = candidate.componentKey;
  if (!isNonEmptyTrimmed(componentKey)) {
    throw new TypeError('candidates[].componentKey 必须是非空且已 trim 的字符串');
  }
  assertNoAbsolutePathLeak(componentKey, '候选 componentKey');
  if (!IDENT_RE.test(componentKey)) {
    throw new Error(`组件 componentKey '${componentKey}' 不是合法标识符（需匹配 /^[A-Za-z_$][\\w$-]*$/）`);
  }
  if (RESERVED_COMPONENT_KEYS.has(componentKey)) {
    throw new Error(`组件 componentKey '${componentKey}' 是保留/原型危险键：'enabled' 为 validateOptInConfig 保留键；'__proto__'、'constructor'、'prototype' 被 M154 validateOptInConfig 作为保留键拒绝（且 '__proto__' 会被普通对象累加触发原型 setter 静默丢弃），拒绝输出 config.components 与 plannedComponentCount 自相矛盾的配置`);
  }

  const candidateGameId = candidate.gameId !== undefined ? candidate.gameId : gameId;
  if (candidateGameId !== undefined) {
    if (typeof candidateGameId !== 'string' || !allowedGames.includes(candidateGameId) || !KNOWN_GAME_IDS.includes(candidateGameId)) {
      throw new Error(`候选组件 '${componentKey}' 的 gameId '${String(candidateGameId)}' 不在已知游戏列表 KNOWN_GAME_IDS（${allowedGames.join(', ')}）内`);
    }
  }

  const desiredModeRaw = candidate.mode !== undefined ? candidate.mode
    : (candidate.desiredMode !== undefined ? candidate.desiredMode
      : (candidate.preferredMode !== undefined ? candidate.preferredMode : 'auto'));
  const desiredMode = desiredModeRaw === 'auto' ? 'auto' : desiredModeRaw;
  if (desiredMode !== 'auto' && !OPT_IN_MODES.includes(desiredMode)) {
    throw new Error(`候选组件 '${componentKey}' 的 mode '${String(desiredMode)}' 非法（支持 ir|reconcile|off|auto）`);
  }

  if (candidate.__offShorthand === true || desiredMode === 'off') {
    const offTemplateId = typeof candidate.templateId === 'string' && isNonEmptyTrimmed(candidate.templateId)
      ? candidate.templateId
      : (recordOrNullTemplateId(candidate, templateIndex) || '__disabled__');
    assertNoAbsolutePathLeak(offTemplateId, `候选组件 '${componentKey}' 的 templateId`);
    const offEntry = {
      templateId: offTemplateId,
      slots: [],
      mode: 'off',
      l1Allowed: false,
    };
    const offNotes = [candidate.__offShorthand === true
      ? "使用 off 简写（false / 'off'），对齐 validateOptInConfig 转换为 { templateId:'__disabled__', mode:'off', slots:[] }"
      : "用户显式指定 mode='off'，组件保持关闭"];
    return {
      entry: offEntry,
      candidateGameId,
      candidateGameIds: candidateGameId ? [candidateGameId] : [],
      report: {
        componentKey,
        gameId: candidateGameId || gameId || null,
        templateId: offTemplateId,
        templateResolvedBy: candidate.__offShorthand === true ? 'off-shorthand' : 'explicit-off',
        desiredMode: 'off',
        mode: 'off',
        recommendedMode: 'off',
        l1Allowed: false,
        l1Recommended: false,
        l1Reason: 'mode=off 组件不参与 IR/L1 写入',
        reasons: offNotes,
        downgradeReasons: [],
        mappedSlotCount: 0,
        requestedSlotCount: Array.isArray(candidate.slots) ? candidate.slots.length : 0,
        autoSlots: false,
        mappedSlots: [],
        templateFacts: {
          slotOffsetsMode: 'off',
          slotCount: 0,
          dynamicStructureSignals: [],
          sourceLabel: 'off',
        },
      },
    };
  }

  const resolved = resolveTemplateForCandidate(candidate, templateIndex);
  const record = resolved.record;
  const runtimeTemplateId = record ? record.runtimeTemplateId : null;
  if (!record || typeof runtimeTemplateId !== 'string' || runtimeTemplateId.trim() === '') {
    throw new Error(`候选组件 '${componentKey}' 无法确定合法 templateId（请提供 templateId、templateSourceId+variantKey、templateIndex 或 templateDescriptor）`);
  }
  assertNoAbsolutePathLeak(runtimeTemplateId, `候选组件 '${componentKey}' 的 templateId`);

  const { auto, requests, invalidRequests, excludeSet } = normalizeSlotRequests(candidate);
  for (const bad of invalidRequests) {
    context.unmappedSlots.push({
      componentKey,
      gameId: candidateGameId || null,
      slotName: bad.slotName,
      reason: bad.reason,
      reasonCode: bad.reasonCode,
      source: 'candidate.slots',
    });
  }

  const templateSlotMap = new Map();
  const duplicateTemplateSlotNames = new Set();
  const descSlots = record.slots || [];
  for (const s of descSlots) {
    if (templateSlotMap.has(s.name)) duplicateTemplateSlotNames.add(s.name);
    else templateSlotMap.set(s.name, s);
  }

  const bridgeMap = record.slotsProvided
    ? analyzeBridgeSlotMapping(record, options)
    : { byName: new Map(), bySlot: new Map(), visibleFieldOffset: 0 };

  let targetRequests;
  const skipSyntheticUncertainName = (s) => Boolean(s.syntheticNameUncertain || /__[0-9]+$/.test(s.name));
  if (auto) {
    targetRequests = descSlots
      .filter((s) => s.validDescriptor && typeof s.name === 'string' && s.name.trim() !== '' && !excludeSet.has(s.name) && !skipSyntheticUncertainName(s))
      .map((s) => ({ name: s.name, info: null, auto: true }));
    const uniqueByName = new Map();
    for (const req of targetRequests) {
      if (!uniqueByName.has(req.name)) uniqueByName.set(req.name, req);
    }
    targetRequests = Array.from(uniqueByName.values()).sort(compareByKey((r) => r.name));
  } else {
    targetRequests = requests;
  }

  const mappedSpecs = [];
  const mappedInfo = [];
  const mappedDescSlots = [];
  const seenMappedNames = new Set();
  const slotDecisions = [];

  for (const req of targetRequests) {
    const slotName = req.name;
    if (duplicateTemplateSlotNames.has(slotName)) {
      context.unmappedSlots.push({
        componentKey,
        gameId: candidateGameId || null,
        slotName,
        reason: `模板描述符中槽名 '${slotName}' 重复，无法无歧义映射`,
        reasonCode: 'ambiguous-template-slot',
        source: 'template.slots',
      });
      continue;
    }
    const descSlot = templateSlotMap.get(slotName);
    if (!descSlot || !descSlot.validDescriptor) {
      context.unmappedSlots.push({
        componentKey,
        gameId: candidateGameId || null,
        slotName,
        reason: descSlot ? descSlot.reason : `槽名 '${slotName}' 在模板 '${runtimeTemplateId}' 的描述符中不存在`,
        reasonCode: descSlot ? 'invalid-template-slot' : 'slot-not-found',
        source: 'candidate.slots',
        ...(req.info && req.info.type !== undefined ? { requestedType: req.info.type } : {}),
      });
      continue;
    }

    if (record.slotsProvided && descSlot.syntheticNameUncertain === true) {
      context.unmappedSlots.push({
        componentKey,
        gameId: candidateGameId || null,
        slotName,
        type: descSlot.type,
        reason: `槽 '${slotName}' 仅有合成 manifest 偏移而缺少精确 attrName/variationEvidence 证据，名称未经真实模板包证实，保守跳过不硬塞 config.slots`,
        reasonCode: 'synthetic-slot-name-unverified',
        source: 'synthetic-manifest',
      });
      continue;
    }

    if (descSlot.type === 'image') {
      context.unmappedSlots.push({
        componentKey,
        gameId: candidateGameId || null,
        slotName,
        type: descSlot.type,
        reason: `槽 '${slotName}' 为 image 类型：M154 validateSlotSpec 的 ENGINE_SLOT_TYPES 仅接受 ${ENGINE_SLOT_TYPES.join('|')}（opt-in manager 无 image updater，image 槽在 manager 会落 L3），planner 不写入 config.slots，保留 L3 降级`,
        reasonCode: 'engine-unsupported-image-slot',
        source: 'engine-slot-types',
      });
      slotDecisions.push({ name: slotName, mapped: false, reasonCode: 'engine-unsupported-image-slot' });
      continue;
    }

    if (record.slotsProvided) {
      const bridgeEntry = bridgeMap.bySlot.get(descSlot) || bridgeMap.byName.get(slotName);
      if (!bridgeEntry || !bridgeEntry.mapped) {
        context.unmappedSlots.push({
          componentKey,
          gameId: candidateGameId || null,
          slotName,
          type: descSlot.type,
          reason: bridgeEntry
            ? bridgeEntry.reason
            : `槽 '${slotName}' 无法被 AIR1 runtime bridge 映射进 runtime slotMap（缺少可验证的槽偏移/类型描述），放入 config.slots 会导致 updateXxxSlot 抛 unknown slot`,
          reasonCode: bridgeEntry ? `runtime-unmapped-${bridgeEntry.reasonCode}` : 'runtime-slot-mapping-unverified',
          source: 'air1-runtime-bridge',
        });
        slotDecisions.push({ name: slotName, mapped: false, reasonCode: 'runtime-slot-unmapped' });
        continue;
      }
    }

    if (isPlainObject(req.info)) {
      const requestAllowedKeys = [
        'name', 'slotName', 'slot', 'type', 'irType', 'domKind', 'writeKind', 'attrName', 'attribute',
        'prop', 'property', 'selector', 'target', 'index', 'fixedWidth', 'width', 'stateMap', 'valueMap',
        'min', 'max', 'fixedOuterFrame', 'fixedFrame', 'fixedFrameWidth',
      ];
      for (const field of Object.keys(req.info)) {
        if (!requestAllowedKeys.includes(field)) {
          warnings.push(`组件 '${componentKey}' 槽 '${slotName}' 请求字段 '${field}' 不在 SLOT_SPEC_KEYS 内，已忽略以防 validateOptInConfig 拒绝`);
        }
      }
    }

    if (isPlainObject(req.info) && req.info.type !== undefined && req.info.type !== descSlot.type) {
      context.unmappedSlots.push({
        componentKey,
        gameId: candidateGameId || null,
        slotName,
        reason: `请求的 type '${String(req.info.type)}' 与模板槽 '${slotName}' 的实际类型 '${String(descSlot.type)}' 不一致`,
        reasonCode: 'slot-type-mismatch',
        source: 'candidate.slots',
        templateType: descSlot.type,
      });
      continue;
    }

    const built = buildSlotSpecFromDescriptor(descSlot, req.info);
    if (!built.ok) {
      context.unmappedSlots.push({
        componentKey,
        gameId: candidateGameId || null,
        slotName,
        type: descSlot.type,
        domKind: req.info && req.info.domKind !== undefined ? req.info.domKind : (descSlot.rawDomKind || null),
        reason: built.reason,
        reasonCode: built.code,
        source: 'candidate.slots',
      });
      slotDecisions.push({ name: slotName, mapped: false, reasonCode: built.code });
      continue;
    }

    if (seenMappedNames.has(slotName)) {
      context.unmappedSlots.push({
        componentKey,
        gameId: candidateGameId || null,
        slotName,
        reason: `映射结果产生重复槽名 '${slotName}'，已跳过`,
        reasonCode: 'duplicate-mapped-slot',
        source: 'planner',
      });
      continue;
    }

    seenMappedNames.add(slotName);
    mappedSpecs.push(built.spec);
    mappedDescSlots.push(descSlot);
    const bridgeEntry = record.slotsProvided
      ? (bridgeMap.bySlot.get(descSlot) || bridgeMap.byName.get(slotName) || null)
      : { mapped: false, reasonCode: 'no-template-descriptors' };
    const l1Eval = evaluateSlotL1(descSlot, built.spec, req.info, candidate.fixedOuterFrame === true || candidate.hasFixedOuterFrame === true, bridgeEntry);
    mappedInfo.push({ spec: built.spec, descSlot, requestInfo: req.info, l1Eval, bridgeEntry });
    slotDecisions.push({ name: slotName, mapped: true, type: descSlot.type, l1Eligible: l1Eval.l1Eligible });
  }

  mappedSpecs.sort(compareByKey((s) => s.name));
  mappedInfo.sort((a, b) => compareCodeUnit(a.spec.name, b.spec.name));

  const structureReasons = hasDynamicClassOrStructure(record, mappedSpecs, candidate);
  if (!record.slotsProvided && !isPlainObject(candidate.templateDescriptor)) {
    structureReasons.push('仅有 templateId 未提供模板槽位描述符（无法从模板包核实 intrinsicWidthIsolation/动态子结构）');
  }
  if (record.syntheticSlotOffsets) {
    structureReasons.push('模板为 synthetic-layout-v1 合成槽偏移（flags bit0 或 manifest.syntheticSlotOffsets），非真实烘焙布局偏移');
  }
  if (record.externalDeps) {
    const ancestorClasses = Array.isArray(record.externalDeps.externalAncestorClasses) ? record.externalDeps.externalAncestorClasses.length : 0;
    const cssVars = Array.isArray(record.externalDeps.cssVarsUsed) ? record.externalDeps.cssVarsUsed.length : 0;
    if (ancestorClasses > 0 || cssVars > 0) {
      structureReasons.push(`M0a 外部 CSS 依赖未隔离（externalAncestorClasses=${ancestorClasses}, cssVarsUsed=${cssVars}）`);
    }
  }
  if (candidate.intrinsicWidthIsolationProven === false) {
    structureReasons.push('候选显式声明 intrinsicWidthIsolationProven=false');
  }

  const uniqueStructureReasons = Array.from(new Set(structureReasons));
  const allMappedL1Eligible = mappedInfo.length > 0 && mappedInfo.every((item) => item.l1Eval.l1Eligible);
  const hasExplicitFixedOuterFrame = candidate.fixedOuterFrame === true || candidate.hasFixedOuterFrame === true;

  let l1Allowed;
  let recommendedMode;
  let l1Reason;
  const downgradeReasons = [];

  if (mappedSpecs.length === 0) {
    l1Allowed = false;
    recommendedMode = 'reconcile';
    l1Reason = '无成功映射的 IR 槽位，不具备 IR 直写条件，保守建议 reconcile';
    downgradeReasons.push(l1Reason);
  } else if (allMappedL1Eligible && uniqueStructureReasons.length === 0) {
    l1Allowed = true;
    recommendedMode = 'ir';
    const kinds = Array.from(new Set(mappedInfo.map((x) => x.spec.type))).sort(compareCodeUnit).join(',');
    l1Reason = `全部 ${mappedSpecs.length} 个目标槽均满足非侵入 L1 条件（${kinds}；文本槽均 bit0=1 且有固定外框），且无动态类/复杂子结构未决项`;
  } else {
    l1Allowed = false;
    recommendedMode = 'reconcile';
    const reasons = [];
    for (const item of mappedInfo) {
      if (!item.l1Eval.l1Eligible) reasons.push(`槽 '${item.spec.name}': ${item.l1Eval.reason}`);
    }
    reasons.push(...uniqueStructureReasons);
    if (hasExplicitFixedOuterFrame && uniqueStructureReasons.some((r) => r.includes('文本槽虽声明'))) {
      reasons.push('组件已声明固定外框，但部分目标文本槽仍缺 slotFlags bit0');
    }
    l1Reason = Array.from(new Set(reasons)).join('；') || '未满足全部 L1 准入条件，保守关闭 L1';
    downgradeReasons.push(l1Reason);
  }

  if (candidate.l1Allowed !== undefined && typeof candidate.l1Allowed !== 'boolean') {
    throw new TypeError(`候选 '${componentKey}' l1Allowed 必须是 boolean`);
  }

  if (options.forceL1Allowed === false || candidate.l1Allowed === false) {
    l1Allowed = false;
    if (candidate.l1Allowed === false) l1Reason = `${l1Reason}（候选显式声明 l1Allowed=false，已关闭 L1 准入）`;
    if (recommendedMode === 'ir') recommendedMode = 'reconcile';
    downgradeReasons.push(candidate.l1Allowed === false ? '候选显式 l1Allowed=false，auto 推荐同步保守降级为 reconcile' : 'options.forceL1Allowed=false');
  }

  let finalMode;
  let effectiveL1Allowed = l1Allowed;
  const modeNotes = [];
  if (options.preserveExplicitIr !== undefined && typeof options.preserveExplicitIr !== 'boolean') {
    throw new TypeError('options.preserveExplicitIr 必须是 boolean');
  }
  if (candidate.preserveIrMode !== undefined && typeof candidate.preserveIrMode !== 'boolean') {
    throw new TypeError(`候选 '${componentKey}' preserveIrMode 必须是 boolean`);
  }
  const preserveIrMode = options.preserveExplicitIr ?? candidate.preserveIrMode ?? true;

  if (desiredMode === 'off') {
    finalMode = 'off';
    effectiveL1Allowed = false;
    modeNotes.push('用户显式指定 mode=off，组件保持关闭');
  } else if (desiredMode === 'auto') {
    finalMode = recommendedMode;
    effectiveL1Allowed = l1Allowed;
    if (candidate.l1Allowed === false) {
      modeNotes.push('候选显式指定 l1Allowed=false，auto 模式尊重该设置并推荐 mode=reconcile');
    } else if (finalMode === 'reconcile') {
      modeNotes.push(`auto 保守推荐 mode='reconcile'、l1Allowed=false：${l1Reason}`);
    } else {
      modeNotes.push(`auto 推荐 mode='ir'：${l1Reason}`);
    }
  } else if (desiredMode === 'reconcile') {
    finalMode = 'reconcile';
    effectiveL1Allowed = candidate.l1Allowed === undefined ? false : Boolean(candidate.l1Allowed && l1Allowed);
    if (candidate.l1Allowed === true && effectiveL1Allowed !== true) {
      modeNotes.push(`用户请求 l1Allowed=true，但未通过 L1 准入（${l1Reason}），已强制 l1Allowed=false`);
    }
    modeNotes.push('用户显式指定 mode=reconcile，予以保留');
  } else {
    finalMode = 'ir';
    if (!l1Allowed || candidate.l1Allowed === false) {
      effectiveL1Allowed = false;
      if (preserveIrMode) {
        modeNotes.push(`用户显式指定 mode=ir，按请求保留 mode='ir'，但强制降级 l1Allowed=false（原因：${l1Reason}）`);
        warnings.push(`组件 '${componentKey}' 请求 mode='ir' 但未满足 L1 准入，已设 l1Allowed=false（${l1Reason}）`);
      } else {
        finalMode = 'reconcile';
        modeNotes.push(`用户请求 mode='ir' 但未满足 L1 准入，按 preserveExplicitIr=false / preserveIrMode=false 降级为 mode='reconcile'、l1Allowed=false`);
      }
    } else {
      effectiveL1Allowed = candidate.l1Allowed === undefined ? true : Boolean(candidate.l1Allowed);
      modeNotes.push(`用户显式指定 mode='ir' 且槽位满足 L1 候选条件，l1Allowed=${effectiveL1Allowed}`);
    }
  }

  if (mappedSpecs.length === 0 && finalMode === 'ir') {
    finalMode = 'reconcile';
    effectiveL1Allowed = false;
    modeNotes.push('mode=ir 要求 slots 非空（validateOptInConfig 约束），因 0 个槽可映射已自动降级为 mode=reconcile');
  }

  const slotsField = candidate.includeSlotsOnOff === true || finalMode !== 'off'
    ? mappedSpecs.map((spec) => ({ ...spec }))
    : [];

  const extras = sanitizeComponentExtras(candidate);
  const knownTemplates = extras.knownTemplates !== undefined
    ? extras.knownTemplates
    : (finalMode === 'off' ? undefined : defaultKnownTemplatesFor(record, runtimeTemplateId));

  const entry = {
    templateId: runtimeTemplateId,
    slots: slotsField,
    mode: finalMode,
    l1Allowed: effectiveL1Allowed,
    fallbackEnabled: extras.fallbackEnabled,
  };
  if (knownTemplates !== undefined && (Array.isArray(knownTemplates) ? knownTemplates.length > 0 : Object.keys(knownTemplates).length > 0 || finalMode === 'reconcile')) {
    entry.knownTemplates = knownTemplates;
  }
  if (extras.fragmentSlotName !== undefined) entry.fragmentSlotName = extras.fragmentSlotName;

  for (const key of Object.keys(entry)) {
    if (!COMPONENT_KEYS.includes(key)) delete entry[key];
  }

  const componentReport = {
    componentKey,
    gameId: candidateGameId || gameId || null,
    templateId: runtimeTemplateId,
    templateResolvedBy: resolved.resolvedBy,
    ...(resolved.ambiguous ? { ambiguousTemplates: resolved.ambiguous.slice().sort(compareCodeUnit) } : {}),
    desiredMode,
    mode: finalMode,
    recommendedMode,
    l1Allowed: effectiveL1Allowed,
    l1Recommended: l1Allowed,
    l1Reason,
    reasons: modeNotes,
    downgradeReasons,
    mappedSlotCount: mappedSpecs.length,
    requestedSlotCount: auto ? descSlots.length : requests.length + invalidRequests.length,
    autoSlots: auto,
    mappedSlots: mappedInfo.map((item) => ({
      name: item.spec.name,
      type: item.spec.type,
      domKind: item.spec.domKind,
      intrinsicWidthIsolation: Boolean(item.descSlot.intrinsicWidthIsolation),
      slotFlags: item.descSlot.slotFlags,
      l1Eligible: item.l1Eval.l1Eligible,
      l1Reason: item.l1Eval.reason,
      runtimeSlotMapped: item.bridgeEntry ? Boolean(item.bridgeEntry.mapped) : false,
      m0aSlotType: item.descSlot.m0aSlotType,
    })),
    templateFacts: record ? {
      slotOffsetsMode: record.syntheticSlotOffsets ? 'synthetic-layout-v1' : 'declared',
      slotCount: (record.slots || []).length,
      m0aSlotCounts: record.m0aSlotCounts || undefined,
      ...(record.m0bRuntimeNodes !== undefined ? { m0bRuntimeNodes: record.m0bRuntimeNodes, m0bRuntimeInstances: record.m0bRuntimeInstances } : {}),
      dynamicStructureSignals: uniqueStructureReasons,
      sourceLabel: record.sourceLabel,
    } : undefined,
  };

  if (componentReport.templateFacts && componentReport.templateFacts.m0aSlotCounts === undefined) {
    delete componentReport.templateFacts.m0aSlotCounts;
  }
  if (resolved.ambiguous) {
    warnings.push(`组件 '${componentKey}' 的模板引用存在多个候选（${resolved.ambiguous.slice().sort(compareCodeUnit).join(', ')}），已按 code-unit 序确定性选择 '${runtimeTemplateId}'`);
  }

  return { entry, report: componentReport, candidateGameId: candidateGameId || gameId };
}

function buildBuiltinCandidates(input, gameId, templateIndex) {
  const resolvedGameId = gameId || (isPlainObject(input) ? input.gameId : undefined) || DEFAULT_PLANNER_GAME_ID;
  if (!KNOWN_GAME_IDS.includes(resolvedGameId)) {
    throw new Error(`--builtin-example 的 gameId '${String(resolvedGameId)}' 不在 KNOWN_GAME_IDS（${KNOWN_GAME_IDS.join(', ')}）中`);
  }
  const gameRecords = templateIndex.allRecords.filter((r) => !r.gameId || r.gameId === resolvedGameId);
  const withSlots = gameRecords.filter((r) => r.slotsProvided && r.slots.some((s) => s.validDescriptor));
  withSlots.sort((a, b) => {
    const hotA = a.m0bRuntimeNodes || 0;
    const hotB = b.m0bRuntimeNodes || 0;
    if (hotA !== hotB) return hotB - hotA;
    const diff = b.slots.length - a.slots.length;
    if (diff !== 0) return diff;
    return compareCodeUnit(a.runtimeTemplateId, b.runtimeTemplateId);
  });

  const candidates = [];
  const usedTemplates = new Set();
  const maxCandidates = 4;
  for (let i = 0; i < withSlots.length && candidates.length < maxCandidates; i += 1) {
    const record = withSlots[i];
    if (usedTemplates.has(record.runtimeTemplateId)) continue;
    usedTemplates.add(record.runtimeTemplateId);
    const key = `comp_${resolvedGameId.replace(/-/g, '_')}_${candidates.length}`;
    candidates.push({
      componentKey: key,
      gameId: resolvedGameId,
      templateId: record.runtimeTemplateId,
      mode: 'auto',
    });
  }

  if (candidates.length === 0 && templateIndex.allRecords.length > 0) {
    const fallback = templateIndex.allRecords.slice().sort(compareByKey((r) => r.runtimeTemplateId))[0];
    candidates.push({
      componentKey: `comp_${resolvedGameId.replace(/-/g, '_')}_0`,
      gameId: resolvedGameId,
      templateId: fallback.runtimeTemplateId,
      mode: 'auto',
    });
  }

  return { gameId: resolvedGameId, candidates };
}

export function buildBuiltinExample(input, options = {}) {
  const rootInput = isPlainObject(input) ? input : {};
  const index = buildTemplateIndex(rootInput);
  return buildBuiltinCandidates(rootInput, options.gameId || rootInput.gameId, index);
}

export function planOptInConfig(input, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const rootInput = isPlainObject(input) ? input : (Array.isArray(input) ? {} : null);
  if (!Array.isArray(input) && !rootInput) {
    throw new TypeError('planOptInConfig: input 必须是候选配置对象或候选数组');
  }

  const allowedGames = resolveAllowedGames(opts, rootInput || {});
  let gameId = opts.gameId !== undefined ? opts.gameId : (rootInput ? rootInput.gameId : undefined);

  const templateIndex = buildTemplateIndex(rootInput || {});

  if (opts.builtinExample !== undefined && opts.builtinExample !== false) {
    const builtinName = opts.builtinExample === true ? (gameId || DEFAULT_PLANNER_GAME_ID) : opts.builtinExample;
    const builtin = buildBuiltinCandidates(rootInput || {}, builtinName, templateIndex);
    gameId = builtin.gameId;
  }

  const resolvedGameId = gameId !== undefined ? gameId : DEFAULT_PLANNER_GAME_ID;
  if (typeof resolvedGameId !== 'string' || !allowedGames.includes(resolvedGameId)) {
    throw new Error(`未知 gameId '${String(resolvedGameId)}'，必须属于 KNOWN_GAME_IDS（${KNOWN_GAME_IDS.join(', ')}）`);
  }

  let candidates;
  if (Array.isArray(input)) {
    candidates = extractCandidates(input);
  } else if (rootInput.candidates !== undefined || rootInput.components !== undefined) {
    candidates = extractCandidates(rootInput);
  } else if (opts.builtinExample) {
    candidates = buildBuiltinCandidates(rootInput, resolvedGameId, templateIndex).candidates;
  } else {
    candidates = extractCandidates(rootInput);
  }

  const explicitEnabledGames = opts.enabledGames !== undefined ? opts.enabledGames
    : (rootInput.enabledGames !== undefined ? rootInput.enabledGames : undefined);
  if (explicitEnabledGames !== undefined && !Array.isArray(explicitEnabledGames)) {
    throw new TypeError('enabledGames 必须是数组');
  }

  const candidateDeclaredGames = new Set();
  for (const candidate of candidates) {
    if (candidate.gameId !== undefined) {
      if (typeof candidate.gameId !== 'string' || !KNOWN_GAME_IDS.includes(candidate.gameId)) {
        throw new Error(`候选组件 '${String(candidate.componentKey)}' 声明了未知 gameId '${String(candidate.gameId)}'（必须属于 KNOWN_GAME_IDS）`);
      }
      candidateDeclaredGames.add(candidate.gameId);
    }
  }

  const rootGameExplicit = (opts.gameId !== undefined) || (rootInput.gameId !== undefined);
  let enabledGamesSource;
  if (explicitEnabledGames !== undefined) {
    enabledGamesSource = explicitEnabledGames.concat(Array.from(candidateDeclaredGames));
  } else if (candidateDeclaredGames.size > 0 && !rootGameExplicit) {
    enabledGamesSource = Array.from(candidateDeclaredGames);
  } else if (candidateDeclaredGames.size > 0) {
    enabledGamesSource = [resolvedGameId].concat(Array.from(candidateDeclaredGames));
  } else {
    enabledGamesSource = [resolvedGameId];
  }
  const enabledGames = Array.from(new Set(enabledGamesSource)).sort(compareCodeUnit);
  if (enabledGames.length === 0) throw new Error('enabledGames 不能为空数组（至少启用一个 KNOWN_GAME_IDS 中的游戏）');
  for (const gid of enabledGames) {
    if (typeof gid !== 'string' || !allowedGames.includes(gid) || !KNOWN_GAME_IDS.includes(gid)) {
      throw new Error(`enabledGames 包含未知 gameId '${String(gid)}'（不在 KNOWN_GAME_IDS / allowedGames 内）`);
    }
  }

  const enabled = opts.enabled !== undefined ? Boolean(opts.enabled) : (rootInput.enabled !== undefined ? Boolean(rootInput.enabled) : true);
  const budget = sanitizeBudget(opts.budget !== undefined ? opts.budget : rootInput.budget);

  const seenKeys = new Set();
  const duplicates = [];
  for (const candidate of candidates) {
    const key = candidate.componentKey;
    if (typeof key === 'string' && seenKeys.has(key)) duplicates.push(key);
    if (typeof key === 'string') seenKeys.add(key);
  }
  if (duplicates.length > 0) {
    const uniqueDuplicates = Array.from(new Set(duplicates)).sort(compareCodeUnit);
    throw new Error(`候选组件 componentKey 重复/冲突：${uniqueDuplicates.map((k) => `'${k}'`).join(', ')}`);
  }

  const unmappedSlots = [];
  const warnings = [];
  const componentReports = [];
  const rawComponents = new Map();
  const candidateGameByKey = new Map();
  const context = {
    options: opts,
    rootInput,
    allowedGames,
    templateIndex,
    gameId: resolvedGameId,
    unmappedSlots,
    warnings,
    seenTemplateIds: new Map(),
    componentKeysByTemplate: new Map(),
  };

  const orderedCandidates = candidates.slice().sort((a, b) => {
    const ka = typeof a.componentKey === 'string' ? a.componentKey : '';
    const kb = typeof b.componentKey === 'string' ? b.componentKey : '';
    return compareCodeUnit(ka, kb);
  });

  for (let i = 0; i < orderedCandidates.length; i += 1) {
    const planned = buildCandidatePlan(orderedCandidates[i], context);
    const key = planned.entry.componentKey || orderedCandidates[i].componentKey;
    rawComponents.set(key, planned.entry);
    candidateGameByKey.set(key, planned.candidateGameId || resolvedGameId);
    componentReports.push(planned.report);
  }

  unmappedSlots.sort((a, b) => {
    const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).sort(compareCodeUnit);
    for (const k of keys) {
      const cmp = compareCodeUnit(JSON.stringify(a[k] === undefined ? null : a[k]), JSON.stringify(b[k] === undefined ? null : b[k]));
      if (cmp !== 0) return cmp;
    }
    return 0;
  });
  const finalUnmapped = unmappedSlots;
  warnings.sort(compareCodeUnit);

  const sortedComponents = {};
  for (const key of Array.from(rawComponents.keys()).sort(compareCodeUnit)) {
    setOwnKey(sortedComponents, key, rawComponents.get(key));
  }

  const config = {
    version: OPT_IN_SCHEMA_VERSION,
    enabled,
    enabledGames,
    components: sortedComponents,
  };
  if (enabledGames.length === 1 && (rootGameExplicit || candidateDeclaredGames.size > 0 || enabledGames[0] === resolvedGameId)) {
    config.gameId = enabledGames[0];
  }
  if (budget !== undefined) config.budget = budget;

  const validated = validateOptInConfig(config);
  const validatedKeyCount = Object.keys(validated.components).length;
  if (validatedKeyCount !== Object.keys(sortedComponents).length) {
    throw new Error(`权威 validateOptInConfig 规范化后组件数量不一致（输入 ${Object.keys(sortedComponents).length}，输出 ${validatedKeyCount}），拒绝输出自相矛盾配置`);
  }
  const resolvedChecks = [];
  for (const key of Object.keys(sortedComponents).sort(compareCodeUnit)) {
    const component = sortedComponents[key];
    const effectiveGame = candidateGameByKey.get(key) || resolvedGameId;
    const r = resolveComponentOptIn(validated, effectiveGame, key);
    if (enabled && component.mode !== 'off' && !r.engaged) {
      throw new Error(`组件 '${key}' 在目标游戏 '${effectiveGame}' 下未能 engaged（reason=${r.reason}），拒绝输出会串游戏/漏启用的配置`);
    }
    resolvedChecks.push({
      componentKey: key,
      gameId: effectiveGame,
      engaged: r.engaged,
      mode: r.mode,
      l1Allowed: r.l1Allowed,
      reason: r.reason,
      status: r.status,
    });
  }

  const modeSummary = { ir: 0, reconcile: 0, off: 0 };
  for (const c of componentReports) modeSummary[c.mode] = (modeSummary[c.mode] || 0) + 1;

  const report = sanitizeReportStrings({
    plannerVersion: PLANNER_VERSION,
    gameId: resolvedGameId,
    enabledGames,
    validation: {
      validateOptInConfigPassed: true,
      schemaVersion: validated.version,
      enabled: validated.enabled,
    },
    summary: {
      candidateCount: candidates.length,
      plannedComponentCount: Object.keys(sortedComponents).length,
      mappedSlotCount: componentReports.reduce((acc, c) => acc + c.mappedSlotCount, 0),
      unmappedSlotCount: finalUnmapped.length,
      l1AllowedComponentCount: componentReports.filter((c) => c.l1Allowed === true).length,
      modeCounts: modeSummary,
    },
    components: componentReports,
    unmappedSlots: finalUnmapped,
    warnings: Array.from(new Set(warnings)).sort(compareCodeUnit),
    resolution: resolvedChecks,
  });

  const result = deepFreeze({ config, report });
  const cloned = JSON.parse(JSON.stringify(result));
  validateOptInConfig(cloned.config);
  return cloned;
}

export { KNOWN_GAME_IDS, OPT_IN_SCHEMA_VERSION };
