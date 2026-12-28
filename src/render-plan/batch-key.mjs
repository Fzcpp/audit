// Pure JS batchKey packing/unpacking, blend-state/decoding enums, and clipSetId interning.
// Layout follows audit/docs/03-RENDERING-AND-BATCHING.md §2.3 and §5.2. No Node built-ins.

export const U32_MAX = 0xffffffff;

export const PROGRAM_KIND = Object.freeze({
  VEC_A: 0,
  TEX_B: 1,
  CLIP_TEXT_B: 2,
  VEC_FILTER_A: 3,
});

export const PROGRAM_FAMILY = Object.freeze({
  VEC_A: 'vec-a',
  TEX_B: 'tex-b',
  CLIP_TEXT_B: 'clip-text-b',
  VEC_FILTER_A: 'vec-filter-a',
});

export const PROGRAM_FAMILY_NAMES = Object.freeze([
  PROGRAM_FAMILY.VEC_A,
  PROGRAM_FAMILY.TEX_B,
  PROGRAM_FAMILY.CLIP_TEXT_B,
  PROGRAM_FAMILY.VEC_FILTER_A,
]);

const PROGRAM_FAMILY_ALIASES = new Map([
  ['vec-a', 0], ['veca', 0], ['vec', 0], ['batch-a', 0], ['vec-batch', 0],
  ['tex-b', 1], ['texb', 1], ['tex', 1], ['texture', 1], ['texture-b', 1], ['glyph', 1],
  ['clip-text-b', 2], ['clip-text', 2], ['cliptext', 2], ['text-clip', 2], ['clip:text', 2], ['dual-texture', 2],
  ['vec-filter-a', 3], ['vec-filter', 3], ['filter-a', 3], ['vecfilter', 3],
]);

export const SAMPLER_MODE = Object.freeze({
  TEXTURE_2D: 0,
  TEXTURE_2D_ARRAY: 1,
  DUAL_TEXTURE: 2,
});

const SAMPLER_MODE_ALIASES = new Map([
  ['single', 0], ['texture-2d', 0], ['texture2d', 0], ['2d', 0],
  ['array', 1], ['texture-2d-array', 1], ['texture2darray', 1], ['2d-array', 1],
  ['dual', 2], ['dual-texture', 2], ['clip-text', 2], ['two-texture', 2],
]);

export const BLEND_FACTOR = Object.freeze({
  ZERO: 0,
  ONE: 1,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
});

export const BLEND_STATE = Object.freeze({
  STRAIGHT_ALPHA: 0,
  PREMULT_ACCUMULATE: 1,
  PREMULT_OVER: 2,
  NONE: 3,
});

export const BLEND_MODE = Object.freeze({
  STRAIGHT_ALPHA: 'straight-alpha',
  PREMULT_ACCUMULATE: 'premult-accumulate',
  PREMULT_OVER: 'premult-over',
  NONE: 'none',
});

export const BLEND_STATE_NAMES = Object.freeze([
  BLEND_MODE.STRAIGHT_ALPHA,
  BLEND_MODE.PREMULT_ACCUMULATE,
  BLEND_MODE.PREMULT_OVER,
  BLEND_MODE.NONE,
]);

export const BLEND_STATE_FACTORS = Object.freeze({
  0: Object.freeze({ srcRGB: 'SRC_ALPHA', dstRGB: 'ONE_MINUS_SRC_ALPHA', srcAlpha: 'SRC_ALPHA', dstAlpha: 'ONE_MINUS_SRC_ALPHA' }),
  1: Object.freeze({ srcRGB: 'SRC_ALPHA', dstRGB: 'ONE_MINUS_SRC_ALPHA', srcAlpha: 'ONE', dstAlpha: 'ONE_MINUS_SRC_ALPHA' }),
  2: Object.freeze({ srcRGB: 'ONE', dstRGB: 'ONE_MINUS_SRC_ALPHA', srcAlpha: 'ONE', dstAlpha: 'ONE_MINUS_SRC_ALPHA' }),
  3: Object.freeze({ srcRGB: 'ONE', dstRGB: 'ZERO', srcAlpha: 'ONE', dstAlpha: 'ZERO' }),
});

export const PASS_ISLAND_KIND = Object.freeze({
  NONE: 0,
  GROUP: 1,
  MASK: 2,
  FILTER: 3,
  BACKDROP: 4,
  CACHE: 5,
});

export const PASS_ISLAND_KIND_NAMES = Object.freeze(['none', 'group', 'mask', 'filter', 'backdrop', 'cache']);

const PASS_ISLAND_KIND_ALIASES = new Map([
  ['group', 1], ['opacity', 1], ['opacity-group', 1], ['island-1', 1],
  ['mask', 2],
  ['filter', 3], ['multi-filter', 3], ['subtree-filter', 3],
  ['backdrop', 4], ['backdrop-filter', 4],
  ['cache', 5], ['shadow', 5], ['shadow-cache', 5], ['clip-text', 5], ['textclip', 5],
]);

const BLEND_NAME_ALIASES = new Map([
  ['straight-alpha', 0], ['straight', 0], ['straight_alpha', 0], ['src-alpha', 0], ['src_alpha', 0],
  ['srcalpha', 0], ['normal', 0], ['source-alpha', 0], ['source-over', 0], ['source_over', 0], ['sourceover', 0], ['0', 0],
  ['premult-accumulate', 1], ['premult_accumulate', 1], ['premult', 1], ['accumulate', 1],
  ['premultiplied', 1], ['layer', 1], ['blend-func-separate', 1], ['1', 1],
  ['premult-over', 2], ['premult_over', 2], ['over', 2], ['premultiplied-over', 2], ['2', 2],
  ['none', 3], ['disabled', 3], ['no-blend', 3], ['off', 3], ['overwrite', 3], ['3', 3],
]);

const FACTOR_CODES = new Map([
  ['ZERO', BLEND_FACTOR.ZERO], ['0', BLEND_FACTOR.ZERO], [0, BLEND_FACTOR.ZERO],
  ['ONE', BLEND_FACTOR.ONE], ['1', BLEND_FACTOR.ONE], [1, BLEND_FACTOR.ONE],
  ['SRC_ALPHA', BLEND_FACTOR.SRC_ALPHA], ['SRC-ALPHA', BLEND_FACTOR.SRC_ALPHA], ['SRCALPHA', BLEND_FACTOR.SRC_ALPHA],
  [BLEND_FACTOR.SRC_ALPHA, BLEND_FACTOR.SRC_ALPHA],
  ['ONE_MINUS_SRC_ALPHA', BLEND_FACTOR.ONE_MINUS_SRC_ALPHA], ['ONE-MINUS-SRC-ALPHA', BLEND_FACTOR.ONE_MINUS_SRC_ALPHA],
  ['ONEMINUSSRCALPHA', BLEND_FACTOR.ONE_MINUS_SRC_ALPHA], [BLEND_FACTOR.ONE_MINUS_SRC_ALPHA, BLEND_FACTOR.ONE_MINUS_SRC_ALPHA],
]);

function safeDescribeValue(value) {
  try {
    if (value === null || value === undefined) return String(value);
    const t = typeof value;
    if (t === 'string') return JSON.stringify(value);
    if (t === 'number' || t === 'boolean' || t === 'bigint') return String(value);
    if (t === 'symbol') return value.toString();
    return `[${t}]`;
  } catch (_) {
    return '[unprintable]';
  }
}

function requireInteger(value, min, max, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${label}: expected integer in [${min}, ${max}], got ${safeDescribeValue(value)}`);
  }
  return value === 0 ? 0 : value;
}

function isTypedArray(value) {
  try {
    // DataView is an ArrayBuffer view without indexed elements; only genuine
    // typed arrays (numeric BYTES_PER_ELEMENT) count as word/entry sequences.
    return value != null && ArrayBuffer.isView(value) && typeof value.BYTES_PER_ELEMENT === 'number';
  } catch (_) {
    return false;
  }
}

function isDataView(value) {
  try {
    return value != null && typeof value === 'object' && value instanceof DataView;
  } catch (_) {
    return false;
  }
}

function requireArrayLike(value, label) {
  if (value == null || typeof value !== 'object' || typeof value.length !== 'number') {
    throw new TypeError(`${label}: expected array-like value`);
  }
  return value;
}

export function normalizeProgramKind(input) {
  if (typeof input === 'number') return requireInteger(input, 0, 7, 'programKind');
  if (typeof input === 'string') {
    const key = input.trim().toLowerCase();
    if (PROGRAM_FAMILY_ALIASES.has(key)) return PROGRAM_FAMILY_ALIASES.get(key);
    if (/^[0-7]$/.test(key)) return Number(key);
    if (/^kind-[4-7]$/.test(key)) return Number(key.slice(5));
  }
  throw new RangeError(`programFamily: unsupported value ${safeDescribeValue(input)}`);
}

export function programFamilyName(kind) {
  const k = requireInteger(kind, 0, 7, 'programKind');
  return k <= 3 ? PROGRAM_FAMILY_NAMES[k] : `kind-${k}`;
}

export function normalizeSamplerMode(input) {
  if (input === undefined || input === null) return undefined;
  if (typeof input === 'number') return requireInteger(input, 0, 7, 'samplerMode');
  if (typeof input === 'string') {
    const key = input.trim().toLowerCase();
    if (SAMPLER_MODE_ALIASES.has(key)) return SAMPLER_MODE_ALIASES.get(key);
    if (/^[0-7]$/.test(key)) return Number(key);
  }
  throw new RangeError(`samplerMode: unsupported value ${safeDescribeValue(input)}`);
}

function normalizeFactor(value, label) {
  if (typeof value === 'string') {
    const key = value.trim().toUpperCase().replace(/\s+/g, '_');
    if (FACTOR_CODES.has(key)) return FACTOR_CODES.get(key);
    throw new RangeError(`${label}: unsupported blend factor ${safeDescribeValue(value)}`);
  }
  if (typeof value === 'number' && FACTOR_CODES.has(value)) return FACTOR_CODES.get(value);
  throw new RangeError(`${label}: unsupported blend factor ${safeDescribeValue(value)}`);
}

function blendStateFromFactors(input) {
  const opRaw = input.compositeOperation !== undefined ? input.compositeOperation : input.globalCompositeOperation;
  if (opRaw !== undefined) {
    throw new RangeError(`compositeOperation: unsupported value ${safeDescribeValue(opRaw)} (additive/screen/multiply-style composite ops have no batchKey blendState and must not coalesce)`);
  }
  let srcRGB;
  let dstRGB;
  let srcAlpha;
  let dstAlpha;
  if (isTypedArray(input) || Array.isArray(input)) {
    if (input.length < 2 || input.length > 4) throw new RangeError('blendMode factors array must have 2..4 entries');
    srcRGB = input[0];
    dstRGB = input[1];
    srcAlpha = input.length >= 3 ? input[2] : input[0];
    dstAlpha = input.length >= 4 ? input[3] : input[1];
  } else if (input && typeof input === 'object') {
    srcRGB = input.srcRGB !== undefined ? input.srcRGB : (input.srcRgb !== undefined ? input.srcRgb : input.src);
    dstRGB = input.dstRGB !== undefined ? input.dstRGB : (input.dstRgb !== undefined ? input.dstRgb : input.dst);
    srcAlpha = input.srcAlpha !== undefined ? input.srcAlpha : (input.srcA !== undefined ? input.srcA : srcRGB);
    dstAlpha = input.dstAlpha !== undefined ? input.dstAlpha : (input.dstA !== undefined ? input.dstA : dstRGB);
    if (srcRGB === undefined || dstRGB === undefined) {
      throw new TypeError('blendMode factors object requires srcRGB/dstRGB');
    }
  } else {
    throw new TypeError('blendMode factors must be an array or object');
  }
  const tuple = [
    normalizeFactor(srcRGB, 'srcRGB'),
    normalizeFactor(dstRGB, 'dstRGB'),
    normalizeFactor(srcAlpha, 'srcAlpha'),
    normalizeFactor(dstAlpha, 'dstAlpha'),
  ];
  for (const state of [0, 1, 2, 3]) {
    const f = BLEND_STATE_FACTORS[state];
    if (
      normalizeFactor(f.srcRGB, 'srcRGB') === tuple[0]
      && normalizeFactor(f.dstRGB, 'dstRGB') === tuple[1]
      && normalizeFactor(f.srcAlpha, 'srcAlpha') === tuple[2]
      && normalizeFactor(f.dstAlpha, 'dstAlpha') === tuple[3]
    ) {
      return state;
    }
  }
  throw new RangeError(`blendMode factors do not map to a batchKey blendState: ${tuple.join(',')}`);
}

export function normalizeBlendState(input) {
  if (input === undefined || input === null) return BLEND_STATE.STRAIGHT_ALPHA;
  if (typeof input === 'number') return requireInteger(input, 0, 3, 'blendState');
  if (typeof input === 'string') {
    const key = input.trim().toLowerCase();
    if (BLEND_NAME_ALIASES.has(key)) return BLEND_NAME_ALIASES.get(key);
    const compact = key.replace(/\s+/g, '-');
    if (BLEND_NAME_ALIASES.has(compact)) return BLEND_NAME_ALIASES.get(compact);
    throw new RangeError(`blendMode: unsupported value ${safeDescribeValue(input)}`);
  }
  if (typeof input === 'object') {
    const comp = input.compositeOperation !== undefined ? input.compositeOperation : input.globalCompositeOperation;
    if (comp !== undefined) {
      const state = normalizeCompositeOperation(comp);
      return state === undefined ? BLEND_STATE.STRAIGHT_ALPHA : state;
    }
    return blendStateFromFactors(input);
  }
  throw new TypeError(`blendMode: expected number/string/factors, got ${typeof input}`);
}

export function normalizeCompositeOperation(input) {
  if (input === undefined || input === null) return undefined;
  if (typeof input === 'number') return requireInteger(input, 0, 3, 'compositeOperation');
  if (typeof input === 'string') {
    const key = input.trim().toLowerCase();
    if (BLEND_NAME_ALIASES.has(key)) return BLEND_NAME_ALIASES.get(key);
    const compact = key.replace(/\s+/g, '-');
    if (BLEND_NAME_ALIASES.has(compact)) return BLEND_NAME_ALIASES.get(compact);
    throw new RangeError(`compositeOperation: unsupported value ${safeDescribeValue(input)} (additive/screen/multiply-style composite ops have no batchKey blendState and must not coalesce)`);
  }
  if (typeof input === 'object') {
    const raw = input.compositeOperation !== undefined ? input.compositeOperation
      : (input.globalCompositeOperation !== undefined ? input.globalCompositeOperation
        : (input.operation !== undefined ? input.operation : input.op));
    if (raw !== undefined) return normalizeCompositeOperation(raw);
    throw new TypeError('compositeOperation: expected string/number/{compositeOperation}');
  }
  throw new TypeError(`compositeOperation: expected number/string, got ${typeof input}`);
}

export function blendModeName(blendState) {
  return BLEND_STATE_NAMES[requireInteger(blendState, 0, 3, 'blendState')];
}

const TEX_BINDING_KEYS = ['texBinding', 'textureId', 'texId', 'imageId', 'imageResourceId', 'resourceId', 'resId', 'atlasPage', 'atlasPageId', 'page', 'pageIndex', 'texPage', 'textureRef', 'primary', 'texture0', 'binding'];
const AUX_TEX_KEYS = ['auxTexId', 'auxTextureId', 'auxTex', 'secondary', 'texture1', 'auxBinding', 'aux'];

function firstDefinedField(obj, keys) {
  for (const key of keys) {
    if (obj[key] !== undefined) return obj[key];
  }
  return undefined;
}

export function normalizeTextureSet(value) {
  if (value === undefined || value === null) return { texBinding: 0, auxTexId: 0, samplerMode: undefined };
  if (typeof value === 'number') {
    return {
      texBinding: requireInteger(value, 0, 0xffff, 'textureSet'),
      auxTexId: 0,
      samplerMode: undefined,
    };
  }
  if (Array.isArray(value) || isTypedArray(value)) {
    if (value.length === 0) return { texBinding: 0, auxTexId: 0, samplerMode: undefined };
    if (value.length > 2) throw new RangeError('textureSet: array may hold at most [texBinding, auxTexId]');
    const texBinding = requireInteger(value[0], 0, 0xffff, 'textureSet[0]');
    const auxTexId = value.length === 2 ? requireInteger(value[1], 0, 0xff, 'textureSet[1]') : 0;
    return { texBinding, auxTexId, samplerMode: undefined };
  }
  if (typeof value === 'object') {
    const binding = firstDefinedField(value, TEX_BINDING_KEYS);
    const rawBinding = binding !== undefined ? binding : 0;
    const aux = firstDefinedField(value, AUX_TEX_KEYS);
    const rawAux = aux !== undefined ? aux : 0;
    return {
      texBinding: requireInteger(rawBinding, 0, 0xffff, 'textureSet.texBinding'),
      auxTexId: requireInteger(rawAux, 0, 0xff, 'textureSet.auxTexId'),
      samplerMode: value.samplerMode !== undefined ? normalizeSamplerMode(value.samplerMode) : undefined,
    };
  }
  throw new TypeError(`textureSet: unsupported value ${safeDescribeValue(value)}`);
}

export function resolveTexBindingAlias(input) {
  if (!input || typeof input !== 'object') return undefined;
  const v = firstDefinedField(input, TEX_BINDING_KEYS);
  return v !== undefined ? requireInteger(v, 0, 0xffff, 'texBinding') : undefined;
}

export function resolveAuxTexAlias(input) {
  if (!input || typeof input !== 'object') return undefined;
  const v = firstDefinedField(input, AUX_TEX_KEYS);
  return v !== undefined ? requireInteger(v, 0, 0xff, 'auxTexId') : undefined;
}

export function packPassIslandId(kind, slot) {
  const code = normalizePassIslandKind(kind);
  const slotId = requireInteger(slot, 1, 63, 'passIsland.id');
  return code * 64 + slotId;
}

export function normalizePassIslandKind(kind) {
  if (typeof kind === 'number') return requireInteger(kind, 1, 7, 'passIsland.kind');
  if (typeof kind === 'string') {
    const key = kind.trim().toLowerCase();
    if (PASS_ISLAND_KIND_ALIASES.has(key)) return PASS_ISLAND_KIND_ALIASES.get(key);
    if (/^[1-7]$/.test(key)) return Number(key);
  }
  throw new RangeError(`passIsland.kind: unsupported value ${safeDescribeValue(kind)}`);
}

export function passIslandKindName(kindCode) {
  return PASS_ISLAND_KIND_NAMES[requireInteger(kindCode, 0, 7, 'passIsland.kindCode')] || `kind-${kindCode}`;
}

export function decodePassIslandId(passIslandId) {
  if (passIslandId === undefined || passIslandId === null || passIslandId === 0) return null;
  const id = requireInteger(passIslandId, 1, 0xffffffff, 'passIslandId');
  const slot = id % 64;
  const kindCode = Math.floor(id / 64);
  if (slot < 1 || kindCode < 1 || kindCode > 7) {
    throw new RangeError(`passIslandId: malformed encoded island id ${id}`);
  }
  return { kindCode, kind: passIslandKindName(kindCode), slot, passIslandId: id };
}

export function normalizePassIsland(input) {
  if (input === undefined || input === null) return null;
  let kindRaw;
  let slotRaw;
  if (typeof input === 'number') {
    kindRaw = 'group';
    slotRaw = input;
  } else if (Array.isArray(input) || isTypedArray(input)) {
    if (input.length !== 2) throw new RangeError('passIsland: array form must be [kind, id]');
    kindRaw = input[0];
    slotRaw = input[1];
  } else if (typeof input === 'object') {
    kindRaw = input.kind !== undefined ? input.kind : input.passKind;
    slotRaw = input.id !== undefined ? input.id : (input.slot !== undefined ? input.slot : input.targetId);
  } else {
    throw new TypeError(`passIsland: unsupported value ${safeDescribeValue(input)}`);
  }
  if (kindRaw === undefined || kindRaw === null) throw new TypeError('passIsland: missing kind');
  const kindCode = normalizePassIslandKind(kindRaw);
  const slot = requireInteger(slotRaw, 1, 63, 'passIsland.id');
  return Object.freeze({
    kindCode,
    kind: passIslandKindName(kindCode),
    slot,
    targetId: slot,
    passIslandId: kindCode * 64 + slot,
  });
}

export const BATCH_KEY_WORD_COUNT = 3;

export const BATCH_KEY_FIELDS = Object.freeze([
  Object.freeze({ name: 'programKind', word: 0, shift: 0, width: 3 }),
  Object.freeze({ name: 'samplerMode', word: 0, shift: 3, width: 3 }),
  Object.freeze({ name: 'targetId', word: 0, shift: 6, width: 6 }),
  Object.freeze({ name: 'blendState', word: 0, shift: 12, width: 2 }),
  Object.freeze({ name: 'scissorId', word: 0, shift: 14, width: 8 }),
  Object.freeze({ name: 'fragVariant', word: 0, shift: 22, width: 4 }),
  Object.freeze({ name: 'reserved0', word: 0, shift: 26, width: 6 }),
  Object.freeze({ name: 'clipSetId', word: 1, shift: 0, width: 32 }),
  Object.freeze({ name: 'texBinding', word: 2, shift: 0, width: 16 }),
  Object.freeze({ name: 'auxTexId', word: 2, shift: 16, width: 8 }),
  Object.freeze({ name: 'reserved2', word: 2, shift: 24, width: 8 }),
]);

export const STYLE_STATE_KEY_MAP = Object.freeze({
  programFamily: Object.freeze({ batchField: 'programKind', kind: 'enum', values: PROGRAM_FAMILY }),
  blendMode: Object.freeze({ batchField: 'blendState', kind: 'enum', values: BLEND_MODE }),
  textureSet: Object.freeze({ batchField: Object.freeze(['texBinding', 'auxTexId']), kind: 'binding' }),
  clipSetId: Object.freeze({ batchField: 'clipSetId', kind: 'interned-u32' }),
  scissorId: Object.freeze({ batchField: 'scissorId', kind: 'u8' }),
  passIsland: Object.freeze({ batchField: 'targetId', kind: 'island-slot' }),
  flags: Object.freeze({ batchField: 'fragVariant', kind: 'u4' }),
  opacity: Object.freeze({ batchField: null, kind: 'per-instance', note: 'opacity is an instance field and never enters batchKey' }),
});

const GRADIENT_REF_KEYS = ['gradRef', 'gradientRef', 'gradientId', 'gradId'];
const GRADIENT_STOP_BASE_KEYS = ['stopBase'];
function readFirstDefined(input, keys) {
  for (const key of keys) {
    const v = input[key];
    if (v !== undefined) return v;
  }
  return undefined;
}

function requireFiniteRefNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v < 0 || v > 0xffffffff) {
    throw new RangeError(`${label}: expected u32 integer, got ${safeDescribeValue(v)}`);
  }
  return v;
}

function canonicalGradientFingerprint(input) {
  const ref = readFirstDefined(input, GRADIENT_REF_KEYS);
  const nested = input.gradient;
  let stopBase;
  let stopCount;
  let stopsFingerprint;
  if (nested !== undefined && nested !== null) {
    if (typeof nested === 'number') {
      stopsFingerprint = `ref:${String(requireFiniteRefNumber(nested, 'gradient'))}`;
    } else if (typeof nested === 'object' && !Array.isArray(nested) && !isTypedArray(nested)) {
      stopBase = nested.stopBase;
      stopCount = nested.stopCount;
      const stops = nested.stops;
      if (stops !== undefined) {
        if (!Array.isArray(stops) && !isTypedArray(stops)) {
          throw new TypeError('gradient.stops: expected an array');
        }
        const parts = [];
        for (let i = 0; i < stops.length; i += 1) {
          const s = stops[i];
          parts.push(typeof s === 'object' && s !== null && !Array.isArray(s)
            ? JSON.stringify({ o: s.offset ?? s.pos ?? s.position ?? null, c: s.color ?? s })
            : JSON.stringify(s));
        }
        stopsFingerprint = `stops:${parts.join('|')}`;
      }
    } else if (Array.isArray(nested) || isTypedArray(nested)) {
      const parts = [];
      for (let i = 0; i < nested.length; i += 1) {
        const s = nested[i];
        parts.push(typeof s === 'object' && s !== null && !Array.isArray(s)
          ? JSON.stringify({ o: s.offset ?? s.pos ?? s.position ?? null, c: s.color ?? s })
          : JSON.stringify(s));
      }
      stopsFingerprint = `stops:${parts.join('|')}`;
    } else {
      throw new TypeError('gradient: unsupported value');
    }
  }
  if (stopBase === undefined) stopBase = readFirstDefined(input, GRADIENT_STOP_BASE_KEYS);
  if (stopCount === undefined && input.stopCount !== undefined) stopCount = input.stopCount;
  if (ref !== undefined) requireFiniteRefNumber(ref, 'gradientRef');
  if (stopBase !== undefined) requireFiniteRefNumber(stopBase, 'stopBase');
  if (stopCount !== undefined) requireFiniteRefNumber(stopCount, 'stopCount');
  const sig = [ref === undefined ? '' : String(ref), stopBase === undefined ? '' : String(stopBase), stopCount === undefined ? '' : String(stopCount), stopsFingerprint ?? ''].join('\x1f');
  return sig === '\x1f\x1f\x1f' ? null : fnv1a32(sig);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function checkReservedInput(input) {
  for (const key of ['reserved', 'reserved0', 'reservedWord0', 'reserved2', 'reservedWord2', 'reservedBits']) {
    if (hasOwn(input, key) && input[key] !== undefined) {
      const v = input[key];
      if (!(typeof v === 'number' && v === 0)) {
        throw new RangeError(`batchKey: reserved bits must be zero (${key}=${safeDescribeValue(v)})`);
      }
    }
  }
}

function isPackedShape(value) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value) || isTypedArray(value)) return false;
  return value.word0 !== undefined && value.word1 !== undefined && value.word2 !== undefined;
}

function checkPackedDescriptiveConsistency(input, unpacked) {
  const desc = [
    ['programKind', input.programKind, unpacked.programKind],
    ['programFamily', input.programFamily, unpacked.programFamily],
    ['samplerMode', input.samplerMode, unpacked.samplerMode],
    ['targetId', input.targetId, unpacked.targetId],
    ['blendState', input.blendState, unpacked.blendState],
    ['blendMode', input.blendMode, unpacked.blendMode],
    ['scissorId', input.scissorId, unpacked.scissorId],
    ['fragVariant', input.fragVariant, unpacked.fragVariant],
    ['flags', input.flags, unpacked.fragVariant],
    ['clipSetId', input.clipSetId, unpacked.clipSetId],
    ['texBinding', input.texBinding, unpacked.texBinding],
    ['auxTexId', input.auxTexId, unpacked.auxTexId],
  ];
  for (const [field, provided, canonical] of desc) {
    if (provided === undefined) continue;
    // samplerMode:null is the documented "absent" marker (see normalizeSamplerMode
    // and the descriptive path in normalizeBatchKey), so it never disagrees.
    if (field === 'samplerMode' && provided === null) continue;
    if (field === 'flags') {
      requireInteger(provided, 0, 15, 'flags');
      if (provided !== canonical) {
        throw new RangeError(`normalizeBatchKey: packed words disagree with descriptive field ${field} (${safeDescribeValue(provided)} vs ${canonical})`);
      }
    } else if (field === 'programKind') {
      const normalized = normalizeProgramKind(provided);
      if (normalized !== canonical) {
        throw new RangeError(`normalizeBatchKey: packed words disagree with descriptive field ${field} (${normalized} vs ${canonical})`);
      }
    } else if (field === 'blendState') {
      const normalized = requireInteger(provided, 0, 3, 'blendState');
      if (normalized !== canonical) {
        throw new RangeError(`normalizeBatchKey: packed words disagree with descriptive field ${field} (${normalized} vs ${canonical})`);
      }
    } else if (field === 'samplerMode') {
      const normalized = normalizeSamplerMode(provided);
      if (normalized !== canonical) {
        throw new RangeError(`normalizeBatchKey: packed words disagree with descriptive field ${field} (${normalized} vs ${canonical})`);
      }
    } else if (field === 'programFamily') {
      const normalized = normalizeProgramKind(provided);
      if (normalized !== unpacked.programKind) {
        throw new RangeError(`normalizeBatchKey: packed words disagree with descriptive field ${field} (${normalized} vs ${unpacked.programKind})`);
      }
    } else if (field === 'blendMode') {
      const normalized = normalizeBlendState(provided);
      if (normalized !== unpacked.blendState) {
        throw new RangeError(`normalizeBatchKey: packed words disagree with descriptive field ${field} (${normalized} vs ${unpacked.blendState})`);
      }
    } else if (field === 'targetId') {
      requireInteger(provided, 0, 63, 'targetId');
      if (provided !== canonical) {
        throw new RangeError(`normalizeBatchKey: packed words disagree with descriptive field ${field} (${safeDescribeValue(provided)} vs ${canonical})`);
      }
    } else if (field === 'scissorId' || field === 'fragVariant' || field === 'clipSetId' || field === 'texBinding' || field === 'auxTexId') {
      requireInteger(provided, 0, field === 'clipSetId' ? U32_MAX : (field === 'texBinding' ? 0xffff : (field === 'auxTexId' ? 0xff : (field === 'fragVariant' ? 15 : 0xff))), field);
      if (provided !== canonical) {
        throw new RangeError(`normalizeBatchKey: packed words disagree with descriptive field ${field} (${safeDescribeValue(provided)} vs ${canonical})`);
      }
    }
  }
  if (input.textureSet !== undefined) {
    const tex = normalizeTextureSet(input.textureSet);
    if (tex.texBinding !== unpacked.texBinding || tex.auxTexId !== unpacked.auxTexId) {
      throw new RangeError('normalizeBatchKey: packed words disagree with descriptive field textureSet');
    }
    if (tex.samplerMode !== undefined && tex.samplerMode !== unpacked.samplerMode) {
      throw new RangeError('normalizeBatchKey: packed words disagree with descriptive field textureSet.samplerMode');
    }
  }
  if (input.passIsland !== undefined && input.passIsland !== null) {
    const island = normalizePassIsland(input.passIsland);
    if (island.targetId !== unpacked.targetId) {
      throw new RangeError('normalizeBatchKey: packed words disagree with descriptive field passIsland');
    }
  }
  const packedTex = resolveTexBindingAlias(input);
  if (packedTex !== undefined && packedTex !== unpacked.texBinding) {
    throw new RangeError('normalizeBatchKey: packed words disagree with descriptive field texBinding alias');
  }
  const packedAux = resolveAuxTexAlias(input);
  if (packedAux !== undefined && packedAux !== unpacked.auxTexId) {
    throw new RangeError('normalizeBatchKey: packed words disagree with descriptive field auxTexId alias');
  }
  const packedComp = input.compositeOperation !== undefined ? input.compositeOperation
    : (input.globalCompositeOperation !== undefined ? input.globalCompositeOperation : undefined);
  if (packedComp !== undefined) {
    const st = normalizeCompositeOperation(packedComp);
    if (st !== undefined && st !== unpacked.blendState) {
      throw new RangeError('normalizeBatchKey: packed words disagree with descriptive field compositeOperation');
    }
  }
  if (canonicalGradientFingerprint(input) !== null) {
    const fp = canonicalGradientFingerprint(input);
    const low = fp & 0xffff;
    const high = (fp >>> 16) & 0xff;
    if (unpacked.texBinding !== low || unpacked.auxTexId !== high) {
      throw new RangeError('normalizeBatchKey: packed words disagree with descriptive gradient identity');
    }
  }
}

export function normalizeBatchKey(input) {
  try {
    return normalizeBatchKeyInner(input);
  } catch (err) {
    if (err instanceof RangeError || err instanceof TypeError) throw err;
    // Hostile property getters on the input must fail closed with the same
    // error classes the descriptive path raises, never leak the raw getter error.
    throw asFailClosedTypeError('normalizeBatchKey: unreadable input', err);
  }
}

function normalizeBatchKeyInner(input) {
  if (Array.isArray(input) || isTypedArray(input)) {
    // A bare word triple is the unpacked-words shape, not descriptive fields;
    // route it through the packed path instead of silently zeroing every field.
    const unpacked = unpackBatchKey(input);
    return normalizeBatchKeyInner(unpacked);
  }
  if (!input || typeof input !== 'object') throw new TypeError('normalizeBatchKey: expected an object');
  if (isPackedShape(input)) {
    const unpacked = unpackBatchKey(input);
    checkPackedDescriptiveConsistency(input, unpacked);
    return normalizeBatchKeyInner(unpacked);
  }
  checkReservedInput(input);

  const hasProgramFamily = input.programFamily !== undefined;
  const hasProgramKind = input.programKind !== undefined;
  if (hasProgramFamily && hasProgramKind) {
    const fromFamily = normalizeProgramKind(input.programFamily);
    const fromKind = normalizeProgramKind(input.programKind);
    if (fromFamily !== fromKind) {
      throw new RangeError(`normalizeBatchKey: programFamily/programKind mismatch (${fromFamily} vs ${fromKind})`);
    }
  }
  const programKindRaw = hasProgramFamily ? input.programFamily
    : (hasProgramKind ? input.programKind : PROGRAM_KIND.VEC_A);
  const programKind = normalizeProgramKind(programKindRaw);

  const compOp = input.compositeOperation !== undefined ? input.compositeOperation
    : (input.globalCompositeOperation !== undefined ? input.globalCompositeOperation : undefined);
  const compState = compOp !== undefined ? normalizeCompositeOperation(compOp) : undefined;

  let blendState;
  const hasBlendMode = input.blendMode !== undefined;
  const hasBlendState = input.blendState !== undefined;
  if (hasBlendMode && hasBlendState) {
    const fromMode = normalizeBlendState(input.blendMode);
    const fromState = requireInteger(input.blendState, 0, 3, 'blendState');
    if (fromMode !== fromState) {
      throw new RangeError(`normalizeBatchKey: blendMode/blendState mismatch (${fromMode} vs ${fromState})`);
    }
    blendState = fromMode;
  } else if (hasBlendMode) {
    blendState = normalizeBlendState(input.blendMode);
  } else if (hasBlendState) {
    blendState = requireInteger(input.blendState, 0, 3, 'blendState');
  } else if (compState !== undefined) {
    // A caller carrying only compositeOperation/globalCompositeOperation (string or
    // numeric) adopts its mapped blendState instead of colliding with the default.
    blendState = compState;
  } else {
    blendState = BLEND_STATE.STRAIGHT_ALPHA;
  }
  if (compState !== undefined && compState !== blendState) {
    throw new RangeError(`normalizeBatchKey: compositeOperation/blendState mismatch (${compState} vs ${blendState})`);
  }

  let textureSet;
  const topTexBinding = resolveTexBindingAlias(input);
  const topAuxTexId = resolveAuxTexAlias(input);
  for (const key of TEX_BINDING_KEYS) {
    const v = input[key];
    if (v !== undefined && requireInteger(v, 0, 0xffff, key) !== topTexBinding) {
      throw new RangeError(`normalizeBatchKey: conflicting texture binding aliases (${key} vs texBinding)`);
    }
  }
  for (const key of AUX_TEX_KEYS) {
    const v = input[key];
    if (v !== undefined && requireInteger(v, 0, 0xff, key) !== topAuxTexId) {
      throw new RangeError(`normalizeBatchKey: conflicting aux texture aliases (${key} vs auxTexId)`);
    }
  }
  if (input.textureSet !== undefined) {
    textureSet = normalizeTextureSet(input.textureSet);
    if (topTexBinding !== undefined && topTexBinding !== textureSet.texBinding) {
      throw new RangeError('normalizeBatchKey: textureSet/texBinding mismatch');
    }
    if (topAuxTexId !== undefined && topAuxTexId !== textureSet.auxTexId) {
      throw new RangeError('normalizeBatchKey: textureSet/auxTexId mismatch');
    }
  } else {
    textureSet = {
      texBinding: topTexBinding !== undefined ? topTexBinding : 0,
      auxTexId: topAuxTexId !== undefined ? topAuxTexId : 0,
      samplerMode: undefined,
    };
  }
  const gradientFingerprint = canonicalGradientFingerprint(input);
  const hasGradientIdentity = gradientFingerprint !== null;

  let targetId;
  if (input.passIsland !== undefined && input.passIsland !== null) {
    const island = normalizePassIsland(input.passIsland);
    targetId = island.targetId;
    if (input.targetId !== undefined && requireInteger(input.targetId, 0, 63, 'targetId') !== targetId) {
      throw new RangeError('normalizeBatchKey: passIsland/targetId mismatch');
    }
  } else {
    targetId = input.targetId !== undefined ? requireInteger(input.targetId, 0, 63, 'targetId') : 0;
  }

  if (input.samplerMode !== undefined && input.samplerMode !== null && textureSet.samplerMode !== undefined) {
    if (normalizeSamplerMode(input.samplerMode) !== textureSet.samplerMode) {
      throw new RangeError('normalizeBatchKey: samplerMode/textureSet.samplerMode mismatch');
    }
  }
  const samplerModeRaw = input.samplerMode !== undefined && input.samplerMode !== null ? input.samplerMode : textureSet.samplerMode;
  let samplerMode;
  if (samplerModeRaw !== undefined) samplerMode = normalizeSamplerMode(samplerModeRaw);
  else if (programKind === PROGRAM_KIND.CLIP_TEXT_B) samplerMode = SAMPLER_MODE.DUAL_TEXTURE;
  else if (textureSet.auxTexId > 0) samplerMode = SAMPLER_MODE.DUAL_TEXTURE;
  else samplerMode = SAMPLER_MODE.TEXTURE_2D;

  let fragVariantRaw = 0;
  if (input.fragVariant !== undefined && input.flags !== undefined) {
    const a = requireInteger(input.fragVariant, 0, 15, 'fragVariant');
    const b = requireInteger(input.flags, 0, 15, 'flags');
    if (a !== b) throw new RangeError('normalizeBatchKey: fragVariant/flags mismatch');
    fragVariantRaw = a;
  } else if (input.fragVariant !== undefined) {
    fragVariantRaw = requireInteger(input.fragVariant, 0, 15, 'fragVariant');
  } else if (input.flags !== undefined) {
    fragVariantRaw = requireInteger(input.flags, 0, 15, 'flags');
  }

  const clipSetId = input.clipSetId !== undefined ? requireInteger(input.clipSetId, 0, U32_MAX, 'clipSetId') : 0;
  let outTexBinding = textureSet.texBinding;
  let outAuxTexId = textureSet.auxTexId;
  if (hasGradientIdentity) {
    if (outTexBinding !== 0 || outAuxTexId !== 0) {
      throw new RangeError('normalizeBatchKey: gradient identity and texture binding cannot share the texBinding/auxTexId words of the 3-word key (explicit non-coalescing: split the batch upstream)');
    }
    // FROZEN-LAYOUT TRADE-OFF: the 3-word key has no dedicated gradient slot, so gradient
    // identity is packed into the texBinding (16b) / auxTexId (8b) words, with the
    // 0x00/0x00 fingerprint escaped to auxTexId 0xff. For gradient items the unpacked
    // texBinding / auxTexId (and batchKey.textureSet) hold that gradient fingerprint and
    // must NOT be consumed as a texture binding (consumers must branch on gradient identity
    // before binding textures; a gradient item never carries a non-zero texture binding).
    outTexBinding = gradientFingerprint & 0xffff;
    outAuxTexId = (gradientFingerprint >>> 16) & 0xff;
    if (outTexBinding === 0 && outAuxTexId === 0) outAuxTexId = 0xff;
  }
  return {
    programKind,
    samplerMode,
    targetId,
    blendState,
    scissorId: input.scissorId !== undefined ? requireInteger(input.scissorId, 0, 0xff, 'scissorId') : 0,
    fragVariant: fragVariantRaw,
    clipSetId,
    texBinding: outTexBinding,
    auxTexId: outAuxTexId,
  };
}

export function packBatchKey(input) {
  try {
    return packBatchKeyInner(input);
  } catch (err) {
    if (err instanceof RangeError || err instanceof TypeError) throw err;
    // Mirror normalizeBatchKey: hostile getters fail closed, never leak raw.
    throw asFailClosedTypeError('packBatchKey: unreadable input', err);
  }
}

function packBatchKeyInner(input) {
  if (Array.isArray(input) || isTypedArray(input)) {
    const [word0, word1, word2] = readTriple(input);
    const reserved0 = (word0 >>> 26) & 0x3f;
    const reserved2 = (word2 >>> 24) & 0xff;
    if (reserved0 !== 0 || reserved2 !== 0) {
      throw new RangeError(`packBatchKey: reserved bits must be zero (reserved0=${reserved0}, reserved2=${reserved2})`);
    }
    return { word0, word1, word2 };
  }
  if (isPackedShape(input)) {
    checkPackedDescriptiveConsistency(input, unpackBatchKey(input));
    const [word0, word1, word2] = readTriple(input);
    const reserved0 = (word0 >>> 26) & 0x3f;
    const reserved2 = (word2 >>> 24) & 0xff;
    if (reserved0 !== 0 || reserved2 !== 0) {
      throw new RangeError(`packBatchKey: reserved bits must be zero (reserved0=${reserved0}, reserved2=${reserved2})`);
    }
    return { word0, word1, word2 };
  }
  const k = normalizeBatchKey(input);
  const word0 = (
    k.programKind
    | (k.samplerMode << 3)
    | (k.targetId << 6)
    | (k.blendState << 12)
    | (k.scissorId << 14)
    | (k.fragVariant << 22)
  ) >>> 0;
  const word1 = k.clipSetId >>> 0;
  const word2 = (k.texBinding | (k.auxTexId << 16)) >>> 0;
  return { word0, word1, word2 };
}

export function packBatchKeyWords(input) {
  const packed = packBatchKey(input);
  return [packed.word0, packed.word1, packed.word2];
}

function readTriple(packed) {
  let w0;
  let w1;
  let w2;
  if (Array.isArray(packed) || isTypedArray(packed)) {
    if (packed.length !== 3) throw new RangeError('unpackBatchKey: word array must have length 3');
    [w0, w1, w2] = packed;
  } else if (packed && typeof packed === 'object') {
    try {
      w0 = packed.word0 !== undefined ? packed.word0 : (packed.w0 !== undefined ? packed.w0 : (packed[0]));
      w1 = packed.word1 !== undefined ? packed.word1 : (packed.w1 !== undefined ? packed.w1 : (packed[1]));
      w2 = packed.word2 !== undefined ? packed.word2 : (packed.w2 !== undefined ? packed.w2 : (packed[2]));
    } catch (err) {
      if (err instanceof RangeError || err instanceof TypeError) throw err;
      throw asFailClosedTypeError('unpackBatchKey: unreadable packed words', err);
    }
  } else {
    throw new TypeError('unpackBatchKey: expected {word0,word1,word2} or a 3-element word array');
  }
  return [
    requireInteger(w0, 0, U32_MAX, 'word0'),
    requireInteger(w1, 0, U32_MAX, 'word1'),
    requireInteger(w2, 0, U32_MAX, 'word2'),
  ];
}

export function unpackBatchKey(packed) {
  const [word0, word1, word2] = readTriple(packed);
  const reserved0 = (word0 >>> 26) & 0x3f;
  const reserved2 = (word2 >>> 24) & 0xff;
  if (reserved0 !== 0 || reserved2 !== 0) {
    throw new RangeError(`unpackBatchKey: reserved bits must be zero (reserved0=${reserved0}, reserved2=${reserved2})`);
  }
  const programKind = word0 & 0x7;
  const samplerMode = (word0 >>> 3) & 0x7;
  const targetId = (word0 >>> 6) & 0x3f;
  const blendState = (word0 >>> 12) & 0x3;
  const scissorId = (word0 >>> 14) & 0xff;
  const fragVariant = (word0 >>> 22) & 0xf;
  const clipSetId = word1 >>> 0;
  const texBinding = word2 & 0xffff;
  const auxTexId = (word2 >>> 16) & 0xff;
  return {
    programKind,
    programFamily: programFamilyName(programKind),
    samplerMode,
    targetId,
    blendState,
    blendMode: blendModeName(blendState),
    scissorId,
    fragVariant,
    clipSetId,
    texBinding,
    auxTexId,
    textureSet: [texBinding, auxTexId],
  };
}

// Canonical style-state entry point: semantically identical states must produce identical
// packed words so order.mjs can merge them into contiguous batches. Differences that are
// per-instance by design (opacity, color transform/tint, primMode) never enter the key and
// therefore never split a batch. A clipChain/clips/clipSet on the input is interned through
// opts.clipInterner and resolved to clipSetId BEFORE normalization, so an item carrying a
// precomputed clipSetId and an item carrying the equal clip chain canonicalize identically;
// without an interner a chain input throws (mirroring buildDrawPlan) instead of silently
// dropping the clip to clipSetId 0.
function asFailClosedTypeError(prefix, err) {
  const detail = safeDescribeValue(err && err.message !== undefined ? err.message : err);
  return new TypeError(`${prefix} (${detail})`);
}

// order.mjs buildDrawPlan keys entries by calling canonicalizeStyleState(raw) and then
// re-normalizing a fixed forwarded-field subset of raw (blendMode, blendState, textureSet,
// texBinding, auxTexId, samplerMode, ...), so the alias spellings resolved here (textureId,
// atlasPage, auxTextureId, compositeOperation, gradRef, gradient, stopBase, ...) never
// reach normalizeBatchKey through that caller, and no gradient field is forwarded at all.
// To keep the grouping boundary honest without editing order.mjs, canonicalizeStyleState
// projects the resolved canonical values back onto the input as non-enumerable own
// properties when the canonical spelling is absent (alias-only items keep their own
// visible keys, so Object.keys/JSON output is unchanged), letting the forwarded subset
// carry them. Because the forwarded subset never includes gradient identity, gradient items
// always project the resolved gradient fingerprint (stored by normalizeBatchKey in
// normalized.texBinding/auxTexId) through non-enumerable textureSet and any
// present-but-zero texBinding/auxTexId overrides: otherwise a gradient item carrying the
// canonical zero texture spelling that in-tree producers emit (textureSet [0,0]/0/{},
// texBinding:0, auxTexId:0) either coalesces with plain/different-gradient items or throws
// a spurious textureSet/texBinding mismatch. Those overrides replace existing zero texture
// spellings non-enumerably (the zero spelling is omitted from Object.keys/JSON instead of
// exposing the fingerprint as a texture binding), so a second canonicalizeStyleState call
// (which spreads only enumerable own keys) re-derives the same fingerprint, keeping the
// projection idempotent.
// Items with canonical spellings need no projection and still work; non-extensible items
// carrying any alias spelling fail closed instead of silently coalescing into a
// neighbouring batch.
const PROJECTION_ALIAS_KEYS = [
  'textureId', 'texId', 'imageId', 'imageResourceId', 'resourceId', 'resId',
  'atlasPage', 'atlasPageId', 'page', 'pageIndex', 'texPage', 'textureRef',
  'primary', 'texture0', 'binding', 'auxTextureId', 'auxTex', 'secondary',
  'texture1', 'auxBinding', 'aux',
  'compositeOperation', 'globalCompositeOperation',
  'gradRef', 'gradientRef', 'gradientId', 'gradId', 'gradient', 'stopBase', 'stopCount',
];

function projectCanonicalStyleForGrouping(input, normalized) {
  const writes = [];
  if (canonicalGradientFingerprint(input) !== null) {
    writes.push(['textureSet', [normalized.texBinding, normalized.auxTexId]]);
    if (input.texBinding !== undefined) writes.push(['texBinding', normalized.texBinding]);
    if (input.auxTexId !== undefined) writes.push(['auxTexId', normalized.auxTexId]);
  } else if (input.textureSet === undefined) {
    writes.push(['textureSet', [normalized.texBinding, normalized.auxTexId]]);
  }
  if (input.samplerMode === undefined) writes.push(['samplerMode', normalized.samplerMode]);
  if (input.blendMode === undefined && input.blendState === undefined) writes.push(['blendState', normalized.blendState]);
  if (writes.length === 0) return;
  let extensible = false;
  try {
    extensible = Object.isExtensible(input);
  } catch (_) {
    extensible = false;
  }
  if (!extensible) {
    let hasAlias = false;
    for (const key of PROJECTION_ALIAS_KEYS) {
      if (input[key] !== undefined) {
        hasAlias = true;
        break;
      }
    }
    if (hasAlias) {
      throw new TypeError('canonicalizeStyleState: non-extensible input carries alias spellings that must be canonicalized on the item');
    }
    return;
  }
  for (const [key, value] of writes) {
    Object.defineProperty(input, key, { value, enumerable: false, configurable: true, writable: true });
  }
}

export function canonicalizeStyleState(input, opts = {}) {
  if (!input || typeof input !== 'object') throw new TypeError('canonicalizeStyleState: expected an object');
  let interner;
  try {
    interner = opts && typeof opts === 'object' ? opts.clipInterner : undefined;
  } catch (_) {
    interner = undefined;
  }
  let clipSetId;
  let chain;
  try {
    clipSetId = input.clipSetId;
    if (clipSetId === undefined || clipSetId === null) {
      chain = input.clipChain !== undefined ? input.clipChain
        : (input.clips !== undefined ? input.clips : input.clipSet);
    }
  } catch (err) {
    throw asFailClosedTypeError('canonicalizeStyleState: unreadable style state', err);
  }
  if (clipSetId === undefined || clipSetId === null) {
    if (chain !== undefined && chain !== null) {
      let internFn;
      try {
        internFn = interner ? interner.internClipSet : undefined;
      } catch (err) {
        throw asFailClosedTypeError('canonicalizeStyleState: unreadable clipInterner', err);
      }
      if (!interner || typeof internFn !== 'function') {
        throw new TypeError('canonicalizeStyleState: clipChain/clips/clipSet requires opts.clipInterner or a precomputed clipSetId');
      }
      try {
        clipSetId = internFn.call(interner, chain);
      } catch (err) {
        if (err instanceof RangeError || err instanceof TypeError) throw err;
        throw asFailClosedTypeError('canonicalizeStyleState: clipInterner failed', err);
      }
    } else {
      clipSetId = 0;
    }
  }
  let normalized;
  try {
    normalized = normalizeBatchKey({ ...input, clipSetId });
  } catch (err) {
    // A hostile own-property getter (or a spread failure on a cyclic/throwing input) must
    // fail closed with the same error class normalizeBatchKey would raise on a plain
    // descriptor, never leak the raw getter error type.
    if (err instanceof RangeError || err instanceof TypeError) throw err;
    throw asFailClosedTypeError('canonicalizeStyleState: unreadable style state', err);
  }
  try {
    projectCanonicalStyleForGrouping(input, normalized);
  } catch (err) {
    throw asFailClosedTypeError('canonicalizeStyleState: cannot project canonical style state onto input', err);
  }
  const packed = packBatchKey(normalized);
  return Object.freeze({
    clipSetId: normalized.clipSetId,
    normalized,
    packed: Object.freeze(packed),
    words: Object.freeze([packed.word0, packed.word1, packed.word2]),
  });
}

export function batchKeyWordsString(words) {
  if (!Array.isArray(words) && !isTypedArray(words)) {
    throw new TypeError('batchKeyWordsString: expected [word0, word1, word2]');
  }
  if (words.length !== 3) throw new RangeError('batchKeyWordsString: expected exactly 3 words');
  const [w0, w1, w2] = words;
  return `${requireInteger(w0, 0, U32_MAX, 'word0')}:${requireInteger(w1, 0, U32_MAX, 'word1')}:${requireInteger(w2, 0, U32_MAX, 'word2')}`;
}

export function batchKeyEquals(a, b) {
  const pa = packBatchKey(a);
  const pb = packBatchKey(b);
  return pa.word0 === pb.word0 && pa.word1 === pb.word1 && pa.word2 === pb.word2;
}

export function describeBatchKey(packed) {
  const k = unpackBatchKey(packed);
  return [
    k.programFamily,
    `pg=${k.programKind}`,
    `smp=${k.samplerMode}`,
    `target=${k.targetId}`,
    `blend=${k.blendMode}`,
    `scissor=${k.scissorId}`,
    `frag=${k.fragVariant}`,
    `clip=${k.clipSetId}`,
    `tex=${k.texBinding}`,
    `aux=${k.auxTexId}`,
  ].join(' ');
}

// ---------------------------------------------------------------------------
// clipSetId value interning (docs/03 §5.2)

const F32_BITS_BUFFER = new ArrayBuffer(4);
const F32_BITS_VIEW = new Float32Array(F32_BITS_BUFFER);
const U32_BITS_VIEW = new Uint32Array(F32_BITS_BUFFER);

export function fnv1a32(input) {
  let hash = 0x811c9dc5;
  if (typeof input === 'string') {
    for (let i = 0; i < input.length; i += 1) {
      const code = input.charCodeAt(i);
      hash ^= code & 0xff;
      hash = Math.imul(hash, 0x01000193);
      hash ^= (code >>> 8) & 0xff;
      hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
  }
  if (input && typeof input === 'object') {
    // DataView has no indexed elements; treating it as a word sequence would
    // silently hash as the empty sequence (and break the clip-chain path,
    // which routes through this hash only via canonical key strings).
    if (isDataView(input)) {
      throw new TypeError('fnv1a32: expected string or numeric sequence');
    }
    const isArrayLike = Array.isArray(input) || isTypedArray(input);
    let list;
    if (isArrayLike) {
      list = input;
    } else {
      let len;
      try {
        len = typeof input.length === 'number' ? input.length : undefined;
      } catch (_) {
        throw new TypeError('fnv1a32: unreadable numeric sequence');
      }
      if (len !== undefined) {
        // Empty-input contract is uniform: every empty numeric sequence
        // (string '', [], typed array) hashes to the FNV basis; invalid
        // lengths fail closed instead of silently hashing as empty.
        if (!Number.isInteger(len) || len < 0) {
          throw new TypeError('fnv1a32: expected string or numeric sequence');
        }
        list = input;
      } else {
        let iterable = false;
        try {
          iterable = typeof input[Symbol.iterator] === 'function';
        } catch (_) {
          throw new TypeError('fnv1a32: unreadable numeric sequence');
        }
        if (!iterable) throw new TypeError('fnv1a32: expected string or numeric sequence');
        try {
          list = Array.from(input);
        } catch (_) {
          throw new TypeError('fnv1a32: expected string or numeric sequence');
        }
        if (!Array.isArray(list)) {
          throw new TypeError('fnv1a32: expected string or numeric sequence');
        }
      }
    }
    for (let i = 0; i < list.length; i += 1) {
      let raw;
      try {
        raw = list[i];
      } catch (_) {
        throw new TypeError(`fnv1a32: unreadable word at index ${i}`);
      }
      if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
        throw new TypeError(`fnv1a32: expected finite integer word at index ${i}, got ${safeDescribeValue(raw)}`);
      }
      let word = raw >>> 0;
      for (let b = 0; b < 4; b += 1) {
        hash ^= word & 0xff;
        hash = Math.imul(hash, 0x01000193);
        word >>>= 8;
      }
    }
    return hash >>> 0;
  }
  throw new TypeError('fnv1a32: expected string or numeric sequence');
}

function normalizeF32(value, label) {
  if (typeof value !== 'number' || Number.isNaN(value) || !Number.isFinite(value)) {
    throw new RangeError(`${label}: finite number required, got ${safeDescribeValue(value)}`);
  }
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) throw new RangeError(`${label}: out of f32 range: ${safeDescribeValue(value)}`);
  return rounded === 0 ? 0 : rounded;
}

function requireNonNegativeF32(value, label) {
  const v = normalizeF32(value, label);
  return v < 0 ? 0 : v;
}

function f32ToU32(value) {
  F32_BITS_VIEW[0] = value;
  return U32_BITS_VIEW[0] >>> 0;
}

// Rect arrays follow the baseline geometry convention [x, y, w, h] everywhere;
// objects use either {x, y, width, height}/{x, y, w, h} or explicit edges
// {x0, y0, x1, y1}. All inputs are normalized to canonical [x0, y0, x1, y1].
function readRectLike(value, label) {
  if (value == null) throw new TypeError(`${label}: missing rect`);
  if (Array.isArray(value) || isTypedArray(value)) {
    if (value.length !== 4) throw new RangeError(`${label}: rect array must be [x, y, w, h] of length 4`);
    const [x, y, w, h] = value;
    return [x, y, x + w, y + h];
  }
  if (typeof value === 'object') {
    if (value.x0 !== undefined || value.y0 !== undefined || value.x1 !== undefined || value.y1 !== undefined) {
      return [value.x0, value.y0, value.x1, value.y1];
    }
    if (value.x !== undefined || value.left !== undefined) {
      const x = value.x !== undefined ? value.x : value.left;
      const y = value.y !== undefined ? value.y : value.top;
      const w = value.width !== undefined ? value.width : value.w;
      const h = value.height !== undefined ? value.height : value.h;
      return [x, y, x + w, y + h];
    }
    if (value.width !== undefined || value.w !== undefined) {
      const w = value.width !== undefined ? value.width : value.w;
      const h = value.height !== undefined ? value.height : value.h;
      return [0, 0, w, h];
    }
  }
  throw new TypeError(`${label}: unsupported rect shape`);
}

function fnv1a32Reverse(input) {
  if (input === null || input === undefined) throw new TypeError('fnv1a32Reverse: expected string or numeric sequence');
  let hash = 0x811c9dc5;
  if (typeof input === 'string') {
    for (let i = input.length - 1; i >= 0; i -= 1) {
      const code = input.charCodeAt(i);
      hash ^= code & 0xff;
      hash = Math.imul(hash, 0x01000193);
      hash ^= (code >>> 8) & 0xff;
      hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
  }
  // Internally only ever called with the canonical key string; accept numeric
  // sequences under the same fail-closed word contract as fnv1a32.
  if (!Array.isArray(input) && !isTypedArray(input)) {
    throw new TypeError('fnv1a32Reverse: expected string or numeric sequence');
  }
  for (let i = input.length - 1; i >= 0; i -= 1) {
    const raw = input[i];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
      throw new TypeError(`fnv1a32Reverse: expected finite integer word at index ${i}, got ${safeDescribeValue(raw)}`);
    }
    let word = raw >>> 0;
    for (let b = 0; b < 4; b += 1) {
      hash ^= word & 0xff;
      hash = Math.imul(hash, 0x01000193);
      word >>>= 8;
    }
  }
  return hash >>> 0;
}

function canonicalizeClipPathString(raw) {
  let text = raw.trim().toLowerCase();
  if (text === '') return '';
  text = text.replace(/\s+/g, ' ');
  text = text.replace(/\s*([(),/])\s*/g, '$1');
  text = text.replace(/-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi, (token) => {
    const num = Number(token);
    if (!Number.isFinite(num)) throw new RangeError(`clipPath: non-finite numeric token ${token}`);
    if (num === 0) return '0';
    return String(num);
  });
  return text;
}

function canonicalizeClipPathValue(raw, label) {
  if (raw === undefined || raw === null || raw === false) return null;
  if (raw === true) return { flagOnly: true, text: null };
  if (typeof raw === 'string') {
    const text = canonicalizeClipPathString(raw);
    if (text === '') throw new RangeError(`${label}: clipPath string must not be empty`);
    return { flagOnly: false, text };
  }
  if (typeof raw === 'object') {
    const seen = new Set();
    const walk = (value, pathLabel) => {
      if (value === null) return null;
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) throw new RangeError(`${pathLabel}: non-finite number`);
        return Object.is(value, -0) ? 0 : value;
      }
      if (typeof value === 'string' || typeof value === 'boolean') return value;
      if (Array.isArray(value) || isTypedArray(value)) {
        try {
          return Array.from(value, (item, idx) => walk(item, `${pathLabel}[${idx}]`));
        } catch (err) {
          if (err instanceof RangeError || err instanceof TypeError) throw err;
          throw new TypeError(`${pathLabel}: unreadable clipPath array (${safeDescribeValue(err && err.message !== undefined ? err.message : err)})`);
        }
      }
      if (typeof value === 'object') {
        if (seen.has(value)) throw new TypeError(`${pathLabel}: cyclic clipPath object`);
        seen.add(value);
        try {
          const keys = Object.keys(value).sort();
          const out = Object.create(null);
          for (const key of keys) {
            const leaf = value[key];
            if (leaf === undefined) continue;
            out[key] = walk(leaf, `${pathLabel}.${key}`);
          }
          return out;
        } catch (err) {
          if (err instanceof RangeError || err instanceof TypeError) throw err;
          throw new TypeError(`${pathLabel}: unreadable clipPath object (${safeDescribeValue(err && err.message !== undefined ? err.message : err)})`);
        } finally {
          seen.delete(value);
        }
      }
      throw new TypeError(`${pathLabel}: unsupported clipPath value ${typeof value}`);
    };
    let normalized;
    try {
      normalized = walk(raw, label);
    } catch (err) {
      if (err instanceof RangeError || err instanceof TypeError) throw err;
      throw new TypeError(`${label}: unreadable clipPath (${safeDescribeValue(err && err.message !== undefined ? err.message : err)})`);
    }
    return { flagOnly: false, text: JSON.stringify(normalized) };
  }
  throw new TypeError(`${label}: unsupported clipPath type ${typeof raw}`);
}

function readVec(value, length, label) {
  if (!Array.isArray(value) && !isTypedArray(value)) {
    throw new TypeError(`${label}: expected array of length ${length}`);
  }
  if (value.length !== length) throw new RangeError(`${label}: expected length ${length}, got ${value.length}`);
  return Array.from(value, (item, idx) => normalizeF32(item, `${label}[${idx}]`));
}

function parseCssRadiusToken(rawToken, width, height) {
  if (typeof rawToken === 'number') {
    // Route through the same f32 clamp as every numeric radius form so the
    // same semantic radius canonicalizes identically (and f32 overflow throws).
    const v = requireNonNegativeF32(rawToken, 'borderRadius');
    return [v, v];
  }
  const raw = String(rawToken === undefined || rawToken === null ? '0px' : rawToken).trim().split(/\s+/)[0] || '0px';
  if (raw.endsWith('%')) {
    const parsedPct = Number.parseFloat(raw);
    if (parsedPct === Infinity || parsedPct === -Infinity) {
      throw new RangeError(`borderRadius: finite radius required, got ${safeDescribeValue(raw)}`);
    }
    const pct = (Number.isNaN(parsedPct) ? 0 : parsedPct) / 100;
    const axis = (base) => {
      const v = pct * base;
      if (!Number.isFinite(v)) {
        throw new RangeError(`borderRadius: non-finite radius from ${safeDescribeValue(raw)}`);
      }
      // Negative percents clamp to 0 exactly like the numeric forms; positive
      // values must be f32-representable before any box scaling, like every
      // other radius form (a percent of a huge box can overflow f32 even
      // when the f64 product is finite).
      return v <= 0 ? 0 : requireNonNegativeF32(v, 'borderRadius');
    };
    return [axis(width), axis(height)];
  }
  const parsed = Number.parseFloat(raw);
  if (parsed === Infinity || parsed === -Infinity) {
    throw new RangeError(`borderRadius: finite radius required, got ${safeDescribeValue(raw)}`);
  }
  if (Number.isNaN(parsed) || parsed < 0) return [0, 0];
  // f64-finite but f32-overflowing radii throw here, consistent with the
  // numeric forms, instead of slipping into the canonical key.
  const value = requireNonNegativeF32(parsed, 'borderRadius');
  return [value, value];
}

// Mirrors renderer.js parseRadiusUncached/radiusOf: per-corner longhands fall
// back to style.borderRadius; percentages use box width/height; all corners are
// scaled together when the radius sums overflow the box.
function radiiFromStyle(style, width, height, label) {
  if (!style || typeof style !== 'object') return [0, 0, 0, 0, 0, 0, 0, 0];
  const names = ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius'];
  const pairs = names.map((name) => {
    const raw = style[name] !== undefined && style[name] !== null ? style[name] : style.borderRadius;
    if (raw === undefined || raw === null) return [0, 0];
    if (typeof raw !== 'string' && typeof raw !== 'number') {
      throw new TypeError(`${label}.style.${name}: expected CSS radius string or number`);
    }
    return parseCssRadiusToken(raw, width, height);
  });
  // Non-finite sums are overflow, not "no radius": fail closed instead of
  // letting scale = width / Infinity = 0 collapse distinct huge radii onto
  // the zero-radius key.
  for (const pairIdx of [0, 1, 2, 3]) {
    for (let axisIdx = 0; axisIdx < 2; axisIdx += 1) {
      if (!Number.isFinite(pairs[pairIdx][axisIdx])) {
        throw new RangeError(`${label}.style.borderRadius: non-finite radius`);
      }
    }
  }
  const sumsX = [pairs[0][0] + pairs[1][0], pairs[3][0] + pairs[2][0]];
  const sumsY = [pairs[0][1] + pairs[3][1], pairs[1][1] + pairs[2][1]];
  let scale = 1;
  for (const sum of sumsX) {
    if (!Number.isFinite(sum)) throw new RangeError(`${label}.style.borderRadius: non-finite radius sum`);
    if (sum > 0) scale = Math.min(scale, width / sum);
  }
  for (const sum of sumsY) {
    if (!Number.isFinite(sum)) throw new RangeError(`${label}.style.borderRadius: non-finite radius sum`);
    if (sum > 0) scale = Math.min(scale, height / sum);
  }
  if (!Number.isFinite(scale)) throw new RangeError(`${label}.style.borderRadius: non-finite radius scale`);
  const flat = [];
  for (const pair of pairs) flat.push(pair[0] * scale, pair[1] * scale);
  // Single-corner scaling still needs the f32 contract: huge radii that fit
  // f64 but overflow f32 must throw here, like the numeric forms, rather
  // than slip into the canonical key as f32-Infinity words.
  for (let i = 0; i < flat.length; i += 1) {
    if (!Number.isFinite(flat[i])) throw new RangeError(`${label}.style.borderRadius: non-finite radius`);
    flat[i] = requireNonNegativeF32(flat[i], `${label}.style.borderRadius[${i}]`);
  }
  return flat;
}

function readRadiiShapes(raw, label) {
  if (!Array.isArray(raw) && !isTypedArray(raw)) {
    throw new TypeError(`${label}: expected flat 8 numbers or 4 x [rx, ry] pairs`);
  }
  if (raw.length === 8 && !Array.isArray(raw[0]) && !isTypedArray(raw[0])) {
    const flat = [];
    for (let i = 0; i < 8; i += 1) flat.push(requireNonNegativeF32(raw[i], `${label}[${i}]`));
    return flat;
  }
  if (raw.length === 4) {
    const flat = [];
    for (let i = 0; i < 4; i += 1) {
      const pair = raw[i];
      if (!Array.isArray(pair) && !isTypedArray(pair)) {
        throw new TypeError(`${label}[${i}]: expected [rx, ry] pair`);
      }
      if (pair.length !== 2) throw new RangeError(`${label}[${i}]: radius pair must have length 2`);
      flat.push(requireNonNegativeF32(pair[0], `${label}[${i}][0]`), requireNonNegativeF32(pair[1], `${label}[${i}][1]`));
    }
    return flat;
  }
  throw new RangeError(`${label}: expected 8 flat numbers or 4 x [rx, ry] pairs`);
}

function resolveEntryRadii(entry, width, height, clipPathOnly, label) {
  if (entry.radii !== undefined && entry.radii !== null) return readRadiiShapes(entry.radii, `${label}.radii`);
  if (entry.radius !== undefined && entry.radius !== null) {
    const raw = entry.radius;
    if (Array.isArray(raw) || isTypedArray(raw)) {
      if (raw.length === 2 && !Array.isArray(raw[0]) && !isTypedArray(raw[0])) {
        const pair = [requireNonNegativeF32(raw[0], `${label}.radius[0]`), requireNonNegativeF32(raw[1], `${label}.radius[1]`)];
        return [...pair, ...pair, ...pair, ...pair];
      }
      return readRadiiShapes(raw, `${label}.radius`);
    }
    if (typeof raw === 'number') {
      const v = requireNonNegativeF32(raw, `${label}.radius`);
      return [v, v, v, v, v, v, v, v];
    }
    if (typeof raw === 'string') {
      const pair = parseCssRadiusToken(raw, width, height).map(
        (v, idx) => requireNonNegativeF32(v, `${label}.radius[${idx}]`),
      );
      return [...pair, ...pair, ...pair, ...pair];
    }
    throw new TypeError(`${label}.radius: unsupported value type ${typeof raw}`);
  }
  if (!clipPathOnly && entry.style) return radiiFromStyle(entry.style, width, height, label);
  return [0, 0, 0, 0, 0, 0, 0, 0];
}

const IDENTITY_WORLD = Object.freeze([1, 0, 0, 1, 0, 0]);
const IDENTITY_WORLD_U32 = Object.freeze(IDENTITY_WORLD.map((v) => f32ToU32(v)));

function worldIsIdentity(world) {
  for (let i = 0; i < 6; i += 1) {
    if (f32ToU32(world[i]) !== IDENTITY_WORLD_U32[i]) return false;
  }
  return true;
}

export function canonicalizeClipEntry(entry, index = 0) {
  const label = `clipChain[${index}]`;
  if (!entry || typeof entry !== 'object') throw new TypeError(`${label}: clip entry must be an object`);

  let flags = 0;
  if (entry.flags !== undefined) flags = requireInteger(entry.flags, 0, 7, `${label}.flags`);
  const setBit = (mask, value) => {
    if (value === undefined) return;
    if (typeof value !== 'boolean') throw new TypeError(`${label}: flag must be boolean`);
    flags = value ? (flags | mask) : (flags & ~mask);
  };
  setBit(1, entry.isRadiusShape !== undefined ? entry.isRadiusShape : entry.radiusShape);
  setBit(2, entry.isClipShape !== undefined ? entry.isClipShape : entry.clipShape);
  if (entry.clipPathOnly !== undefined) setBit(2, Boolean(entry.clipPathOnly));
  if (entry.isClipPath !== undefined) setBit(2, Boolean(entry.isClipPath));
  if (entry.pathOnly !== undefined) setBit(2, Boolean(entry.pathOnly));

  const rectRaw = readRectLike(entry.rect !== undefined ? entry.rect : entry.geometry, `${label}.rect`);
  const rect = rectRaw.map((v, idx) => normalizeF32(v, `${label}.rect[${idx}]`));
  const boxWidth = Math.max(0, rect[2] - rect[0]);
  const boxHeight = Math.max(0, rect[3] - rect[1]);
  const clipPathOnly = (flags & 2) !== 0;

  let world = IDENTITY_WORLD.slice();
  if (entry.world !== undefined && entry.world !== null) {
    world = readVec(entry.world, 6, `${label}.world`);
  }
  const nonIdentityWorld = !worldIsIdentity(world);
  if (nonIdentityWorld) flags |= 4;
  else flags &= ~4;

  const radii = resolveEntryRadii(entry, boxWidth, boxHeight, clipPathOnly, label);

  const styleClipPath = entry.style && typeof entry.style === 'object' ? entry.style.clipPath : undefined;
  let clipPathRaw = entry.clipPath !== undefined ? entry.clipPath : styleClipPath;
  if (typeof clipPathRaw === 'string' && clipPathRaw.trim().toLowerCase() === 'none') clipPathRaw = null;
  let clipPath = null;
  if (clipPathRaw !== undefined && clipPathRaw !== null) {
    const normalizedClipPath = canonicalizeClipPathValue(clipPathRaw, `${label}.clipPath`);
    if (normalizedClipPath) {
      if (normalizedClipPath.flagOnly || normalizedClipPath.text !== null) flags |= 2;
      clipPath = normalizedClipPath.text;
    }
  }

  // Canonical clip shape record: flags + rect[4] + world[6] + radii[8] = 19 f32 words
  // (docs/03 §5.2 text says 18 f32; the listed fields actually sum to 19, tracked in M25 finding).
  const rectWords = rect.map(f32ToU32);
  const worldWords = world.map(f32ToU32);
  const radiiWords = radii.map(f32ToU32);
  // Structured JSON encoding auto-escapes control chars (U+0001), '|' and backslashes,
  // so a clipPath string can never inject another entry's canonical bytes.
  const canonicalData = [flags, ...rectWords, ...worldWords, ...radiiWords, clipPath];

  return Object.freeze({
    flags,
    rect: Object.freeze(rect),
    world: Object.freeze(world),
    radii: Object.freeze(radii),
    clipPath,
    rectWords: Object.freeze(rectWords),
    worldWords: Object.freeze(worldWords),
    radiiWords: Object.freeze(radiiWords),
    canonicalData: Object.freeze(canonicalData),
    key: JSON.stringify(canonicalData),
  });
}

export function canonicalizeClipChain(clips) {
  if (clips === undefined || clips === null) {
    return Object.freeze({ entries: Object.freeze([]), key: '' });
  }
  // A DataView is not an entry sequence: fail closed instead of silently
  // dropping a non-empty chain to the empty key.
  if (isDataView(clips)) {
    throw new TypeError('clipChain: expected an array of clip entries');
  }
  if (!Array.isArray(clips) && !isTypedArray(clips)) {
    if (typeof clips !== 'object' || typeof clips.length !== 'number') {
      throw new TypeError('clipChain: expected an array of clip entries');
    }
    if (!Number.isInteger(clips.length) || clips.length < 0) {
      throw new TypeError('clipChain: expected an array of clip entries');
    }
  }
  if (clips.length === 0) return Object.freeze({ entries: Object.freeze([]), key: '' });
  const entries = [];
  for (let i = 0; i < clips.length; i += 1) entries.push(canonicalizeClipEntry(clips[i], i));
  return Object.freeze({
    entries: Object.freeze(entries),
    key: JSON.stringify(entries.map((entry) => entry.canonicalData)),
  });
}

function mixClipHash(base, secondary) {
  let h = Math.imul(((base >>> 0) ^ 0x9e3779b9) >>> 0, 0x85ebca6b) >>> 0;
  h = (h ^ (secondary >>> 0)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

export class ClipSetInterner {
  constructor(options = {}) {
    let hash;
    let secondaryHash;
    try {
      const opts = options == null ? {} : options;
      hash = opts.hash !== undefined ? opts.hash : fnv1a32;
      secondaryHash = opts.secondaryHash !== undefined ? opts.secondaryHash : fnv1a32Reverse;
    } catch (err) {
      if (err instanceof RangeError || err instanceof TypeError) throw err;
      throw asFailClosedTypeError('ClipSetInterner: unreadable options', err);
    }
    if (typeof hash !== 'function') throw new TypeError('ClipSetInterner: hash must be a function');
    if (typeof secondaryHash !== 'function') throw new TypeError('ClipSetInterner: secondaryHash must be a function');
    this._hash = hash;
    this._secondaryHash = secondaryHash;
    this._keyToId = new Map();
    this._idToKey = new Map();
    this._collisions = 0;
    this._probes = 0;
  }

  get size() {
    return this._keyToId.size;
  }

  get collisions() {
    return this._collisions;
  }

  get probes() {
    return this._probes;
  }

  stats() {
    return { count: this._keyToId.size, collisions: this._collisions, probes: this._probes };
  }

  lookup(clips) {
    const { key } = canonicalizeClipChain(clips);
    if (key === '') return 0;
    const id = this._keyToId.get(key);
    return id === undefined ? 0 : id;
  }

  internClipSet(clips) {
    const { key } = canonicalizeClipChain(clips);
    if (key === '') return 0;
    const existing = this._keyToId.get(key);
    if (existing !== undefined) return existing;

    let digest;
    try {
      digest = this._hash(key);
    } catch (err) {
      if (err instanceof RangeError || err instanceof TypeError) throw err;
      throw asFailClosedTypeError('ClipSetInterner: hash function failed', err);
    }
    if (typeof digest !== 'number' || !Number.isInteger(digest) || digest < 0 || digest > U32_MAX) {
      throw new RangeError('ClipSetInterner: hash function must return a u32 integer');
    }
    let secondary;
    try {
      secondary = this._secondaryHash(key);
    } catch (err) {
      if (err instanceof RangeError || err instanceof TypeError) throw err;
      throw asFailClosedTypeError('ClipSetInterner: secondaryHash function failed', err);
    }
    if (typeof secondary !== 'number' || !Number.isInteger(secondary) || secondary < 0 || secondary > U32_MAX) {
      throw new RangeError('ClipSetInterner: secondaryHash function must return a u32 integer');
    }
    // Mix the caller hash with a content-derived secondary hash so constant/colliding
    // primary hashes still assign stable ids independent of insertion order; collisions
    // then walk a deterministic content-derived stride.
    const start = mixClipHash(digest, secondary);
    const step = ((secondary ^ 0x9e3779b9) | 1) >>> 0;
    let attempt = 0;
    let candidate = start === 0 ? 0x9e3779b9 : start;
    let collided = false;
    while (this._idToKey.has(candidate)) {
      if (!collided) {
        collided = true;
        this._collisions += 1;
      }
      this._probes += 1;
      attempt += 1;
      candidate = (start + Math.imul(attempt, step)) >>> 0;
      if (candidate === 0) candidate = 1;
    }
    this._keyToId.set(key, candidate);
    this._idToKey.set(candidate, key);
    return candidate;
  }

  intern(clips) {
    return this.internClipSet(clips);
  }

  getKey(id) {
    const key = this._idToKey.get(id);
    return key === undefined ? null : key;
  }
}

export function createClipSetInterner(options = {}) {
  return new ClipSetInterner(options);
}
