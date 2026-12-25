import {
  FORMAT_VERSION,
  MAGIC,
  SECTION_DIRECTORY_ENTRY_SIZE,
  FIXED_HEADER_SIZE,
  align4,
  buildContainer,
  buildStringsSection,
  decodeStringPool,
  getString,
  openContainer,
} from '../../src/ir/container.mjs';
import {
  ByteWriter,
  asUint8Array,
  readU16,
} from '../../src/ir/bytes.mjs';
import {
  PATCH_VALUE_TYPES,
  SET_F32,
  SET_I32,
  SET_U32,
  SET_VISIBLE,
  APPLY_STATE_PATCH,
} from '../../src/ir/slots.mjs';
import {
  INTRINSIC_WIDTH_PROOF_VERSION,
  INTRINSIC_WIDTH_REASON_CODES,
  proveIntrinsicWidthIsolation,
  proveTemplatesIntrinsicWidth,
} from './intrinsic-width-proof.mjs';

export {
  INTRINSIC_WIDTH_PROOF_VERSION,
  INTRINSIC_WIDTH_REASON_CODES,
  proveIntrinsicWidthIsolation,
  proveTemplatesIntrinsicWidth,
};

export const INTRINSIC_WIDTH_PROOF_POLICIES = Object.freeze({
  PRESERVE_EXPLICIT: 'preserve-explicit',
  STRICT: 'strict',
});

const INTRINSIC_WIDTH_PROOF_POLICY_SET = new Set(['preserve-explicit', 'strict']);

function resolveIntrinsicWidthProofConfig(input) {
  const nested = isPlainObject(input.options) ? input.options : {};
  const flag = input.intrinsicWidthProof !== undefined ? input.intrinsicWidthProof : nested.intrinsicWidthProof;
  let policyRaw = input.intrinsicWidthProofPolicy !== undefined ? input.intrinsicWidthProofPolicy
    : (nested.intrinsicWidthProofPolicy !== undefined ? nested.intrinsicWidthProofPolicy
      : (flag === 'strict' ? 'strict' : 'preserve-explicit'));
  if (typeof policyRaw !== 'string' || !INTRINSIC_WIDTH_PROOF_POLICY_SET.has(policyRaw)) {
    throw new RangeError(`compileAir1Package: intrinsicWidthProofPolicy must be 'preserve-explicit' or 'strict' (got ${String(policyRaw)})`);
  }
  const hasStyleRules = input.styleRules !== undefined || nested.styleRules !== undefined || input.styleContext !== undefined || nested.styleContext !== undefined;
  const enabled = flag === true || flag === 'strict' || (flag !== false && hasStyleRules);
  return {
    enabled,
    policy: policyRaw,
    options: {
      intrinsicWidthProof: flag,
      intrinsicWidthProofPolicy: policyRaw,
      ...(isPlainObject(input.intrinsicWidthProofOptions) ? input.intrinsicWidthProofOptions : (isPlainObject(nested.intrinsicWidthProofOptions) ? nested.intrinsicWidthProofOptions : {})),
    },
    styleRules: input.styleRules !== undefined ? input.styleRules : nested.styleRules,
    styleContext: input.styleContext !== undefined ? input.styleContext : nested.styleContext,
  };
}

function buildProofStyleContextForTemplate(rawTemplate, normalizedNodes, proofConfig) {
  const base = isPlainObject(proofConfig.styleContext) ? { ...proofConfig.styleContext } : {};
  if (Array.isArray(proofConfig.styleContext) || typeof proofConfig.styleContext === 'string') {
    if (!base.cssText && typeof proofConfig.styleContext === 'string') base.cssText = proofConfig.styleContext;
    if (!base.rules && Array.isArray(proofConfig.styleContext)) base.rules = proofConfig.styleContext;
  }
  if (Array.isArray(proofConfig.styleRules)) {
    base.rules = Array.isArray(base.rules) ? [...base.rules, ...proofConfig.styleRules] : proofConfig.styleRules.slice();
  }
  if (isPlainObject(rawTemplate.styleContext)) {
    Object.assign(base, rawTemplate.styleContext);
  } else if (Array.isArray(rawTemplate.styleContext)) {
    base.rules = Array.isArray(base.rules) ? [...base.rules, ...rawTemplate.styleContext] : rawTemplate.styleContext.slice();
  }
  if (Array.isArray(rawTemplate.styleRules)) {
    base.rules = Array.isArray(base.rules) ? [...base.rules, ...rawTemplate.styleRules] : rawTemplate.styleRules.slice();
  }
  if (Array.isArray(rawTemplate.rules) && base.rules === undefined) {
    base.rules = rawTemplate.rules;
  }
  if (Array.isArray(normalizedNodes)) {
    base.nodes = normalizedNodes;
  }
  return base;
}

function applyIntrinsicWidthProofs({ input, proofConfig, templates, templateRanges, slotRows, nodeRows, strings }) {
  const intrinsicProofs = [];
  let provenCount = 0;

  // Reconstruct full node objects from the exact normalized SEC_NODES rows + string pool so 8-tuples,
  // tagStrIdx / staticClassListStrIdx and parentLocalIndex match emitted binary data 1:1.
  const materializeNodeForProof = (nodeRow, rawNode, label, templateNodeCount) => {
    const parentRaw = nodeRow[0];
    const parentLocalIndex = parentRaw === U32_NONE ? null : parentRaw;
    const tagStrIdx = nodeRow[1];
    const clsStrIdx = nodeRow[2];
    const tag = tagStrIdx < strings.length ? String(strings[tagStrIdx]) : '';
    const staticClasses = clsStrIdx < strings.length ? String(strings[clsStrIdx]) : '';
    const extra = isPlainObject(rawNode) ? rawNode : {};
    const { tagStrIdx: _ignoredTagIdx, staticClassListStrIdx: _ignoredClsIdx, ...restExtra } = extra;
    void _ignoredTagIdx; void _ignoredClsIdx;
    void label;
    return {
      ...restExtra,
      parentLocalIndex,
      tag,
      staticClasses,
      nodeFlags: nodeRow[7],
      childStartIndex: nodeRow[3],
      childCount: nodeRow[4],
      templateNodeCount,
    };
  };

  for (let ti = 0; ti < templates.length; ti += 1) {
    const t = templates[ti];
    const tr = templateRanges[ti];
    let normalizedNodes;
    if (t.nodesInput) {
      normalizedNodes = [];
      for (let ni = 0; ni < t.nodesInput.length; ni += 1) {
        const row = nodeRows[tr.firstNodeIndex + ni];
        const rawNode = t.nodesInput[ni];
        normalizedNodes.push(materializeNodeForProof(row, rawNode, `templates[${ti}].nodes[${ni}]`, t.nodesInput.length));
      }
    } else if (tr.nodeCount > 0) {
      // Global input.nodes rows or placeholder node rows.
      const globalNodes = Array.isArray(input.nodes) ? input.nodes : null;
      normalizedNodes = [];
      for (let ni = 0; ni < tr.nodeCount; ni += 1) {
        const row = nodeRows[tr.firstNodeIndex + ni] || [U32_NONE, 0, 0, 0, 0, 0, 0, NODE_FLAG_PLACEHOLDER];
        const rawNode = globalNodes && globalNodes[tr.firstNodeIndex + ni];
        normalizedNodes.push(materializeNodeForProof(row, rawNode, `templates[${ti}].nodes[${ni}]`, tr.nodeCount));
      }
    } else {
      normalizedNodes = null;
    }

    const tplProofStyleContext = buildProofStyleContextForTemplate(t.raw, normalizedNodes, proofConfig);

    for (let si = 0; si < t.slots.length; si += 1) {
      const sr = t.slots[si];
      if (sr.slotKind !== 1) continue;
      const globalSlotIdx = tr.firstSlotIndex + si;
      const slotRow = slotRows[globalSlotIdx];
      const rawSlot = isPlainObject(t.raw.slots[si]) ? t.raw.slots[si] : {};

      // Binary truth: slotRow[1] is ownerNodeLocalIndex actually written into SEC_SLOTS.
      const binaryOwnerNodeLocalIndex = slotRow[1];
      const flagsBefore = slotRow[4];

      // Strip runtime-only fields from slot overlay; slot.style stays a valid explicit CSS source, ownerNodeLocalIndex drives node lookup.
      const proofSlotInput = { ...rawSlot, ownerNodeLocalIndex: binaryOwnerNodeLocalIndex };
      const proofResult = proveIntrinsicWidthIsolation(proofSlotInput, tplProofStyleContext, proofConfig.options);
      const proven = proofResult.proven === true;

      if (proven) {
        slotRow[4] |= SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION;
      } else if (proofConfig.policy === INTRINSIC_WIDTH_PROOF_POLICIES.STRICT) {
        slotRow[4] &= ~SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION;
      }

      const record = {
        templateIndex: ti,
        templateSourceId: t.templateSourceId,
        slotIndex: si,
        globalSlotIndex: globalSlotIdx,
        name: sr.name,
        slotKind: 'text',
        ownerNodeLocalIndex: binaryOwnerNodeLocalIndex,
        proven,
        reasonCode: proofResult.reasonCode,
        evidence: Array.isArray(proofResult.evidence) ? proofResult.evidence.slice() : [],
        policy: proofConfig.policy,
        slotFlagsBeforeProof: flagsBefore,
        explicitIntrinsicWidthIsolation: rawSlot.intrinsicWidthIsolation === true,
        flagsBitBeforeProof: (flagsBefore & SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION) !== 0,
        appliedIntrinsicWidthIsolation: (slotRow[4] & SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION) !== 0,
        flagChangedByProof: (flagsBefore & SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION) !== (slotRow[4] & SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION),
      };
      if (rawSlot.nodeIndex !== undefined && Number(rawSlot.nodeIndex) !== binaryOwnerNodeLocalIndex) {
        record.nodeIndexMismatchWarning = `slot.nodeIndex=${rawSlot.nodeIndex} differs from binary ownerNodeLocalIndex=${binaryOwnerNodeLocalIndex}; proved on binary ownerNodeLocalIndex`;
        record.evidence.push(record.nodeIndexMismatchWarning);
      }
      if (proofResult.provenWidthPx !== undefined) record.provenWidthPx = proofResult.provenWidthPx;
      if (proofResult.widthPercentOfContainingBlock !== undefined) record.widthPercentOfContainingBlock = proofResult.widthPercentOfContainingBlock;
      intrinsicProofs.push(record);
      if (proven) provenCount += 1;
    }
  }

  return {
    intrinsicProofs,
    intrinsicProofSummary: {
      version: INTRINSIC_WIDTH_PROOF_VERSION,
      enabled: true,
      policy: proofConfig.policy,
      textSlotCount: intrinsicProofs.length,
      provenCount,
      unprovenTextCount: intrinsicProofs.length - provenCount,
      appliedFlagCount: intrinsicProofs.filter((p) => p.appliedIntrinsicWidthIsolation).length,
    },
  };
}

// Section numbering follows audit/docs/02-IR-SPEC-AND-SLOTS.md §8.4 verbatim, plus
// the M27 loader extension sections (0x0014/0x0015/0x0020..0x0022) so the M27 loader
// can open emitted packages directly once merged. 0x0009 is reserved and never emitted.
// Adapter boundary for any future loader is sectionType -> logical section name.
export const SPEC_VERSION = 1;
export const COMPILER_SCHEMA_VERSION = 'air1-compiler-1';
export const U32_NONE = 0xffffffff;
export const MAX_INSTANCE_BLOCK_BYTES = 65536;

export const SEC_ENV_BIND = 0x0001;
export const SEC_STRINGS = 0x0002;
export const SEC_TEMPLATES = 0x0003;
export const SEC_NODES = 0x0004;
export const SEC_SLOTS = 0x0005;
export const SEC_DRAW_PLAN = 0x0006;
export const SEC_STATE_PATCH_DIR = 0x0007;
export const SEC_STATE_PATCH_OPS = 0x0008;
export const SEC_STATE_PATCH_VALUES = 0x0009; // reserved by spec v1; never emitted
export const SEC_VAR_INDEX_DIR = 0x000a;
export const SEC_VAR_INDEX_FANOUT = 0x000b;
export const SEC_PROP_MAP = 0x000c;
export const SEC_MEDIA_VARIANTS = 0x000d;
export const SEC_MEDIA_VARIANT_ITEMS = 0x000e;
export const SEC_STYLE_POOL_F32 = 0x000f;
export const SEC_STYLE_POOL_U32 = 0x0010;
export const SEC_LK2_TEMPLATES = 0x0011;
export const SEC_LK2_FRAME_DIR = 0x0012;
export const SEC_LK2_VARINT5_SLOTS = 0x0013;

export const SEC_STYLE_POOL_U16 = 0x0014;
export const SEC_STYLE_POOL_U8 = 0x0015;

export const SEC_TEMPLATE_EXT = 0x0020;
export const SEC_SLOT_META_EXT = 0x0021;
export const SEC_STATE_META_EXT = 0x0022;

export const SECTION_TYPES = Object.freeze({
  SEC_ENV_BIND,
  SEC_STRINGS,
  SEC_TEMPLATES,
  SEC_NODES,
  SEC_SLOTS,
  SEC_DRAW_PLAN,
  SEC_STATE_PATCH_DIR,
  SEC_STATE_PATCH_OPS,
  SEC_STATE_PATCH_VALUES,
  SEC_VAR_INDEX_DIR,
  SEC_VAR_INDEX_FANOUT,
  SEC_PROP_MAP,
  SEC_MEDIA_VARIANTS,
  SEC_MEDIA_VARIANT_ITEMS,
  SEC_STYLE_POOL_F32,
  SEC_STYLE_POOL_U32,
  SEC_LK2_TEMPLATES,
  SEC_LK2_FRAME_DIR,
  SEC_LK2_VARINT5_SLOTS,
  SEC_STYLE_POOL_U16,
  SEC_STYLE_POOL_U8,
  SEC_TEMPLATE_EXT,
  SEC_SLOT_META_EXT,
  SEC_STATE_META_EXT,
});

// Logical section schema: every fixed-stride section's field order in u32 words.
export const SECTION_SCHEMA = Object.freeze({
  SEC_ENV_BIND: Object.freeze({
    type: SEC_ENV_BIND, stride: 32, view: 'viewU32',
    fields: Object.freeze(['bindFlags', 'layoutDprBits', 'renderScaleBits', 'viewportWidthBits', 'viewportHeightBits', 'rootFontPxBits', 'baselineOffBits', 'reserved']),
  }),
  SEC_STRINGS: Object.freeze({ type: SEC_STRINGS, stride: 0, view: 'viewU8', format: 'utf16-string-pool' }),
  SEC_TEMPLATES: Object.freeze({
    type: SEC_TEMPLATES, stride: 32, view: 'viewU32',
    fields: Object.freeze(['templateSourceStrIdx', 'variantKeyStrIdx', 'variantOfTemplateId', 'nodeCount', 'firstNodeIndex', 'slotCount', 'firstSlotIndex', 'flags']),
  }),
  SEC_NODES: Object.freeze({
    type: SEC_NODES, stride: 32, view: 'viewU32',
    fields: Object.freeze(['parentLocalIndex', 'tagStrIdx', 'staticClassListStrIdx', 'childStartIndex', 'childCount', 'firstSlotLocalIdx', 'slotLocalCount', 'nodeFlags']),
  }),
  SEC_SLOTS: Object.freeze({
    type: SEC_SLOTS, stride: 32, view: 'viewU32',
    fields: Object.freeze(['slotKind', 'ownerNodeLocalIndex', 'fieldByteOffsetInInstanceBlock', 'capacity', 'slotFlags', 'param0', 'param1', 'param2']),
  }),
  SEC_DRAW_PLAN: Object.freeze({
    type: SEC_DRAW_PLAN, stride: 16, view: 'viewU32',
    fields: Object.freeze(['ownerSlotLocalIdx', 'primOrTexMode', 'instanceByteOffsetInDrawPool', 'defaultParamRowOrHint']),
  }),
  SEC_STATE_PATCH_DIR: Object.freeze({
    type: SEC_STATE_PATCH_DIR, stride: 16, view: 'viewU32',
    fields: Object.freeze(['entryByteOffsetInPatchOps', 'entryCount', 'dirtyClassMask', 'flagsAndTransitionSpec']),
  }),
  SEC_STATE_PATCH_OPS: Object.freeze({
    type: SEC_STATE_PATCH_OPS, stride: 16, view: 'viewU8',
    fields: Object.freeze(['slotByteOffsetInPool', 'valueType', 'value8Bytes', 'reservedZero']),
  }),
  SEC_STYLE_POOL_F32: Object.freeze({ type: SEC_STYLE_POOL_F32, stride: 4, view: 'viewF32', scalar: 'f32' }),
  SEC_STYLE_POOL_U32: Object.freeze({ type: SEC_STYLE_POOL_U32, stride: 4, view: 'viewU32', scalar: 'u32' }),
  SEC_STYLE_POOL_U16: Object.freeze({ type: SEC_STYLE_POOL_U16, stride: 2, view: 'viewU16', scalar: 'u16' }),
  SEC_STYLE_POOL_U8: Object.freeze({ type: SEC_STYLE_POOL_U8, stride: 1, view: 'viewU8', scalar: 'u8' }),
  SEC_TEMPLATE_EXT: Object.freeze({
    type: SEC_TEMPLATE_EXT, stride: 48, view: 'viewU32',
    fields: Object.freeze([
      'templateKeyU32', 'templateId', 'statePatchStart', 'statePatchCount',
      'f32ByteOffset', 'f32ByteLength', 'u32ByteOffset', 'u32ByteLength',
      'u16ByteOffset', 'u16ByteLength', 'u8ByteOffset', 'u8ByteLength',
    ]),
  }),
  SEC_SLOT_META_EXT: Object.freeze({
    type: SEC_SLOT_META_EXT, stride: 20, view: 'viewU32',
    fields: Object.freeze(['nameStrIdx', 'targetTypeEnum', 'extFlags', 'minBits', 'maxBits']),
  }),
  SEC_STATE_META_EXT: Object.freeze({
    type: SEC_STATE_META_EXT, stride: 8, view: 'viewU32',
    fields: Object.freeze(['stateId', 'reserved']),
  }),
});

// Emit order: ascending sectionType over emitted sections (matches M27 build-sections order).
export const EMIT_SECTION_ORDER = Object.freeze([
  SEC_ENV_BIND,
  SEC_STRINGS,
  SEC_TEMPLATES,
  SEC_NODES,
  SEC_SLOTS,
  SEC_DRAW_PLAN,
  SEC_STATE_PATCH_DIR,
  SEC_STATE_PATCH_OPS,
  SEC_STYLE_POOL_F32,
  SEC_STYLE_POOL_U32,
  SEC_STYLE_POOL_U16,
  SEC_STYLE_POOL_U8,
  SEC_TEMPLATE_EXT,
  SEC_SLOT_META_EXT,
  SEC_STATE_META_EXT,
]);

// M27 load-template.mjs (read from wt-27, unmodified) computes EXPECTED_SCHEMA_HASH from
// this exact word list and FNV-1a-32 (UTF-16LE char codes for text hashing). Mirrored here
// without importing src/ir-loader so M37 has zero dependency on that module.
export const IR_SCHEMA_OPCODE_VALUES = Object.freeze([SET_F32, SET_U32, SET_I32, APPLY_STATE_PATCH, SET_VISIBLE]);

export const SLOT_KIND = Object.freeze({ TEXT: 1, IMAGE: 2, PROGRESS: 3, STATE: 4, VISIBILITY: 5, LIST_OR_FRAGMENT: 6, BUILTIN_PSEUDO_DRAW: 7 });
export const SLOT_KIND_NAMES = Object.freeze({
  1: 'text', 2: 'image', 3: 'progress', 4: 'state', 5: 'visibility', 6: 'listOrFragment', 7: 'builtinPseudoDraw',
});

const SLOT_KIND_ALIASES = new Map([
  ['text', 1], ['textslot', 1], ['1', 1],
  ['image', 2], ['imageslot', 2], ['2', 2],
  ['progress', 3], ['progressslot', 3], ['3', 3],
  ['state', 4], ['stateslot', 4], ['4', 4],
  ['visibility', 5], ['visibilityslot', 5], ['5', 5],
  ['list', 6], ['listorfragment', 6], ['listorfragmentslot', 6], ['fragment', 6], ['fragmentslot', 6], ['6', 6],
  ['builtinpseudodraw', 7], ['pseudo', 7], ['7', 7],
]);

export const SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION = 0x01;
export const SLOT_FLAG_IS_OUT_OF_FLOW = 0x02;
export const SLOT_FLAG_HAS_TRANSITION = 0x04;
export const SLOT_FLAG_IS_PSEUDO_SLOT = 0x08;
export const SLOT_ALLOWED_FLAGS = 0x0f;
export const SLOT_FLAGS = Object.freeze({
  INTRINSIC_WIDTH_ISOLATION: SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION,
  IS_OUT_OF_FLOW: SLOT_FLAG_IS_OUT_OF_FLOW,
  HAS_TRANSITION: SLOT_FLAG_HAS_TRANSITION,
  IS_PSEUDO_SLOT: SLOT_FLAG_IS_PSEUDO_SLOT,
});

export const EXT_FLAG_HAS_MIN = 0x01;
export const EXT_FLAG_HAS_MAX = 0x02;

export const TARGET_TYPE_BYTES = Object.freeze({ 1: 4, 2: 4, 3: 4, 4: 2, 5: 1, 6: 2 });
export const TARGET_TYPE_NAMES = Object.freeze({ 1: 'f32', 2: 'u32', 3: 'i32', 4: 'u16', 5: 'u8', 6: 'i16' });
export const SLOT_TARGET_TYPES = Object.freeze([1, 2, 4, 5]);

export const DIRTY_LAYOUT = 0x01;
export const DIRTY_GEOM = 0x02;
export const DIRTY_FIELD = 0x04;
export const DIRTY_CLASS_ALL = DIRTY_LAYOUT | DIRTY_GEOM | DIRTY_FIELD;
export const DEFAULT_DIRTY_CLASS_MASK = DIRTY_FIELD;

export const CONTAINER_FLAG_HAS_ENV_BIND = 0x01;
export const CONTAINER_FLAG_HAS_FONT_PARTITION = 0x08;
export const CONTAINER_ALLOWED_FLAGS = CONTAINER_FLAG_HAS_ENV_BIND | 0x02 | CONTAINER_FLAG_HAS_FONT_PARTITION;

const TEMPLATE_FLAG_SYNTHETIC_SLOTS = 0x01;
export const TEMPLATE_ALLOWED_FLAGS = 0xffffffff;
export const NODE_FLAG_PLACEHOLDER = 0x01;

const VALUE_TYPE_INPUT_MAP = new Map([
  ['f32', 1], ['float32', 1], ['1', 1],
  ['u32', 2], ['uint32', 2], ['2', 2],
  ['i32', 3], ['int32', 3], ['3', 3],
  ['u16', 4], ['uint16', 4], ['4', 4],
  ['u8', 5], ['uint8', 5], ['byte', 5], ['5', 5],
  ['i16', 6], ['int16', 6], ['6', 6],
]);

// Default targetType per slot kind follows audit/src/runtime/templates.mjs SLOT_EXPECTED_FIELD_TYPE
// (text->f32, image->u32, progress->f32, state->u32, visibility->u16). Callers may override explicitly.
const DEFAULT_TARGET_TYPE_BY_KIND = Object.freeze({
  1: 1,
  2: 2,
  3: 1,
  4: 2,
  5: 4,
  6: 2,
  7: 1,
});

const f32Scratch = new DataView(new ArrayBuffer(4));

export function float32ToBits(value) {
  f32Scratch.setFloat32(0, value, true);
  return f32Scratch.getUint32(0, true);
}

export function bitsToFloat32(bits) {
  f32Scratch.setUint32(0, bits >>> 0, true);
  return f32Scratch.getFloat32(0, true);
}

function fnv1aBytes(h, bytes) {
  let v = h >>> 0;
  for (let i = 0; i < bytes.length; i += 1) {
    v ^= bytes[i];
    v = Math.imul(v, 0x01000193) >>> 0;
  }
  return v >>> 0;
}

export function fnv1a32Text(text) {
  if (typeof text !== 'string') throw new TypeError(`fnv1a32Text: expected string, got ${typeof text}`);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h ^= code & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
    h ^= (code >>> 8) & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function computeCompilerSchemaHash() {
  const words = [
    SPEC_VERSION,
    32, 32, 32, 16, 32, 16, 16, 48, 20, 8,
    SEC_ENV_BIND, SEC_STRINGS, SEC_TEMPLATES, SEC_NODES, SEC_SLOTS, SEC_DRAW_PLAN,
    SEC_STATE_PATCH_DIR, SEC_STATE_PATCH_OPS, SEC_STYLE_POOL_F32, SEC_STYLE_POOL_U32,
    SEC_STYLE_POOL_U16, SEC_STYLE_POOL_U8, SEC_TEMPLATE_EXT, SEC_SLOT_META_EXT, SEC_STATE_META_EXT,
    0, 4, 8, 12, 16, 20, 24, 28,
    0, 4, 8, 12, 16, 20, 24, 28,
    0, 4, 8, 12,
    0, 4, 8, 12,
    0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44,
    0, 4, 8, 12, 16,
    0, 4,
    1, 2, 3, 4, 5,
    1, 2, 4, 8,
    1, 2, 4, 5,
    PATCH_VALUE_TYPES.F32, PATCH_VALUE_TYPES.U32, PATCH_VALUE_TYPES.I32,
    PATCH_VALUE_TYPES.U16, PATCH_VALUE_TYPES.U8, PATCH_VALUE_TYPES.I16,
    ...IR_SCHEMA_OPCODE_VALUES,
    DIRTY_LAYOUT, DIRTY_GEOM, DIRTY_FIELD,
  ];
  const bytes = new Uint8Array(words.length * 4);
  const dv = new DataView(bytes.buffer);
  for (let i = 0; i < words.length; i += 1) dv.setUint32(i * 4, words[i] >>> 0, true);
  let h = fnv1aBytes(0x811c9dc5, bytes);
  h ^= 0x51;
  h = Math.imul(h, 0x01000193) >>> 0;
  return h >>> 0;
}

export const DEFAULT_SCHEMA_HASH = computeCompilerSchemaHash();

// Non-cryptographic-format identity constants for compiler builds; overridable via `hashes`.
// They are deterministic FNV-1a-32 tags of the compiler format revision and font profile identity.
export const DEFAULT_ENGINE_HASH = fnv1a32Text('audit-air1-offline-compiler-engine-v1');
export const DEFAULT_FONT_PROFILE_HASH = fnv1a32Text('audit-font-profile-unbound-logical-px-v1');

const IS_LITTLE_ENDIAN = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
}

function assertU32(v, label) {
  if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) {
    throw new RangeError(`${label}: expected u32 integer in [0, 4294967295], got ${String(v)}`);
  }
  return v;
}

function assertNonNegInt(v, label) {
  if (!Number.isInteger(v) || v < 0 || !Number.isSafeInteger(v)) {
    throw new RangeError(`${label}: expected non-negative integer, got ${String(v)}`);
  }
  return v;
}

function normalizeSlotKind(kind, label = 'slot.kind') {
  let code = null;
  if (typeof kind === 'number') {
    if (SLOT_KIND_NAMES[kind]) code = kind;
  } else if (typeof kind === 'string') {
    code = SLOT_KIND_ALIASES.get(kind.toLowerCase().replace(/[_\-\s]/g, '')) ?? null;
  }
  if (code !== null && code >= 1 && code <= 5) return code;
  throw new Error(`${label}: unsupported slot kind/type '${String(kind)}' (expected 'text'|'image'|'progress'|'state'|'visibility' or 1..5)`);
}

function normalizeValueType(valueType, label = 'valueType', allowedCodes = null) {
  const code = (typeof valueType === 'number' && TARGET_TYPE_NAMES[valueType])
    ? valueType
    : (typeof valueType === 'string' ? VALUE_TYPE_INPUT_MAP.get(valueType.toLowerCase()) : undefined);
  if (code === undefined) throw new Error(`${label}: unsupported type/valueType '${String(valueType)}'`);
  if (allowedCodes && !allowedCodes.includes(code)) {
    throw new Error(`${label}: unsupported targetType '${String(valueType)}' (expected f32/u32/u16/u8)`);
  }
  return code;
}

function validateNumberForType(typeCode, value, label) {
  const name = TARGET_TYPE_NAMES[typeCode];
  if (typeCode === 1) {
    if (typeof value !== 'number' || !Number.isFinite(value) || Number.isNaN(value)) {
      throw new RangeError(`${label}: expected finite non-NaN f32 number, got ${String(value)}`);
    }
    if (!Number.isFinite(Math.fround(value))) throw new RangeError(`${label}: f32 value overflows float32 (${value})`);
    return Math.fround(value);
  }
  if (!Number.isInteger(value)) throw new RangeError(`${label}: ${name} value must be an integer, got ${String(value)}`);
  if (typeCode === 2 && (value < 0 || value > 0xffffffff)) throw new RangeError(`${label}: u32 out of range: ${value}`);
  if (typeCode === 3 && (value < -0x80000000 || value > 0x7fffffff)) throw new RangeError(`${label}: i32 out of range: ${value}`);
  if (typeCode === 4 && (value < 0 || value > 0xffff)) throw new RangeError(`${label}: u16 out of range: ${value}`);
  if (typeCode === 5 && (value < 0 || value > 0xff)) throw new RangeError(`${label}: u8 out of range: ${value}`);
  if (typeCode === 6 && (value < -0x8000 || value > 0x7fff)) throw new RangeError(`${label}: i16 out of range: ${value}`);
  return value;
}

function writeValueByType(dv, byteOffset, typeCode, value) {
  switch (typeCode) {
    case 1: dv.setFloat32(byteOffset, value, true); break;
    case 2: dv.setUint32(byteOffset, value, true); break;
    case 3: dv.setInt32(byteOffset, value, true); break;
    case 4: dv.setUint16(byteOffset, value, true); break;
    case 5: dv.setUint8(byteOffset, value); break;
    case 6: dv.setInt16(byteOffset, value, true); break;
    default: throw new Error(`unsupported valueType code ${typeCode}`);
  }
}

function readValueByType(dv, byteOffset, typeCode) {
  switch (typeCode) {
    case 1: return dv.getFloat32(byteOffset, true);
    case 2: return dv.getUint32(byteOffset, true);
    case 3: return dv.getInt32(byteOffset, true);
    case 4: return dv.getUint16(byteOffset, true);
    case 5: return dv.getUint8(byteOffset);
    case 6: return dv.getInt16(byteOffset, true);
    default: throw new Error(`unsupported valueType code ${typeCode}`);
  }
}

function bytesOfTypedArray(arr) {
  return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
}

const CODE_MARKER_DYNAMIC_CALL = ['ev', 'al('].join('');
const CODE_MARKER_CONSTRUCTOR = ['new ', 'Function'].join('');
const FUNCTION_KEYWORD_RE = /(?:^|[^A-Za-z0-9_$])function\s*[A-Za-z0-9_$]*\s*\(/;
// Case/whitespace evasions of the same markers must not intern either. The
// boundary lookarounds keep ordinary identifiers containing these substrings
// (e.g. `myfunctionName`, `previewalValue`) allowed.
const DYNAMIC_CALL_EVASION_RE = /(?:^|[^A-Za-z0-9_$])eval\s*\(/i;
const CONSTRUCTOR_EVASION_RE = /(?:^|[^A-Za-z0-9_$])new\s+Function\b/i;
const FUNCTION_EVASION_RE = /(?:^|[^A-Za-z0-9_$])function\s*[A-Za-z0-9_$]*\s*\(/i;

function containsCodeMarker(s) {
  return s.includes(CODE_MARKER_DYNAMIC_CALL) || s.includes(CODE_MARKER_CONSTRUCTOR) || FUNCTION_KEYWORD_RE.test(s)
    || DYNAMIC_CALL_EVASION_RE.test(s) || CONSTRUCTOR_EVASION_RE.test(s) || FUNCTION_EVASION_RE.test(s);
}

function normalizeStringList(value, label) {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string' || typeof value[Symbol.iterator] !== 'function') {
    throw new TypeError(`${label}: expected an array or iterable of strings`);
  }
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new TypeError(`${label}: every entry must be a string, got ${typeof item}`);
    if (containsCodeMarker(item)) {
      throw new Error(`${label}: string pool entries must not contain dynamic code markers`);
    }
    out.push(item);
  }
  return out;
}

function normalizeHash(value, fallback, label) {
  if (value === undefined || value === null) return fallback >>> 0;
  if (typeof value === 'string') {
    if (/^0x[0-9a-f]{1,8}$/i.test(value)) return parseInt(value.slice(2), 16) >>> 0;
    return fnv1a32Text(value);
  }
  return assertU32(value, label);
}

export { MAGIC, FORMAT_VERSION, normalizeSlotKind as resolveSlotKindCode, normalizeValueType as resolveValueTypeCode };

function normalizeDefaults(desc, label) {
  const source = desc.defaultBytes || desc.defaults || desc.defaultFields || {};
  if (!isPlainObject(source)) throw new TypeError(`${label}: defaultBytes/defaults must be an object`);
  const pick = (k1, k2) => {
    if (source[k1] !== undefined) return source[k1];
    if (k2 && source[k2] !== undefined) return source[k2];
    if (desc[k1] !== undefined) return desc[k1];
    if (k2 && desc[k2] !== undefined) return desc[k2];
    return undefined;
  };
  const pack = (input, typeCode, fieldLabel) => {
    if (input === undefined || input === null) return new (typeCode === 1 ? Float32Array : typeCode === 4 ? Uint16Array : typeCode === 5 ? Uint8Array : Uint32Array)(0);
    if (!Array.isArray(input) && !ArrayBuffer.isView(input)) throw new TypeError(`${fieldLabel}: expected array or TypedArray`);
    const Ctor = typeCode === 1 ? Float32Array : typeCode === 4 ? Uint16Array : typeCode === 5 ? Uint8Array : typeCode === 3 ? Int32Array : Uint32Array;
    const out = new Ctor(input.length);
    for (let i = 0; i < input.length; i += 1) out[i] = validateNumberForType(typeCode, input[i], `${fieldLabel}[${i}]`);
    return out;
  };
  const rawF32 = pick('f32', 'defaultF32');
  const rawU32 = pick('u32', 'defaultU32');
  const rawU16 = pick('u16', 'defaultU16');
  const rawU8 = pick('u8', 'defaultU8');
  return {
    f32: pack(rawF32, 1, `${label}.defaultF32`),
    u32: pack(rawU32, 2, `${label}.defaultU32`),
    u16: pack(rawU16, 4, `${label}.defaultU16`),
    u8: rawU8 !== undefined ? pack(rawU8, 5, `${label}.defaultU8`) : new Uint8Array(0),
    i32: pick('i32', 'defaultI32') !== undefined ? pack(pick('i32', 'defaultI32'), 3, `${label}.defaultI32`) : null,
    provided: {
      f32: rawF32 !== undefined && rawF32 !== null,
      u32: (rawU32 !== undefined && rawU32 !== null) || (pick('i32', 'defaultI32') !== undefined && pick('i32', 'defaultI32') !== null),
      u16: rawU16 !== undefined && rawU16 !== null,
      u8: rawU8 !== undefined && rawU8 !== null,
    },
  };
}

function normalizePatchEntry(raw, label) {
  let rawOffset;
  let rawType;
  let value;
  if (Array.isArray(raw)) {
    if (raw.length < 3) throw new RangeError(`${label}: entry tuple requires [slotByteOffsetInPool, valueType, value]`);
    [rawOffset, rawType, value] = raw;
  } else if (raw && typeof raw === 'object') {
    rawOffset = raw.slotByteOffsetInPool !== undefined ? raw.slotByteOffsetInPool
      : raw.byteOffsetInPool !== undefined ? raw.byteOffsetInPool
        : raw.byteOffset !== undefined ? raw.byteOffset : raw.offset;
    rawType = raw.valueType !== undefined ? raw.valueType
      : raw.valueTypeCode !== undefined ? raw.valueTypeCode
        : (raw.type !== undefined && typeof raw.type !== 'number') ? raw.type : raw.kind;
    value = raw.value;
  } else {
    throw new TypeError(`${label}: patch entry must be a tuple array or object`);
  }
  assertNonNegInt(rawOffset, `${label}.slotByteOffsetInPool`);
  if (rawOffset % 1 !== 0 || rawOffset > 0xffffffff) throw new RangeError(`${label}.slotByteOffsetInPool must be u32, got ${rawOffset}`);
  const valueType = normalizeValueType(rawType, `${label}.valueType`);
  const bpe = TARGET_TYPE_BYTES[valueType];
  if (rawOffset % bpe !== 0) {
    throw new RangeError(`${label}: byteOffset ${rawOffset} is not ${bpe}-byte aligned for ${TARGET_TYPE_NAMES[valueType]}`);
  }
  if (typeof value !== 'number') throw new TypeError(`${label}.value: expected number, got ${typeof value}`);
  if (valueType === 1 && Number.isNaN(value)) throw new RangeError(`${label}.value: f32 NaN is forbidden in statePatch entries`);
  const normalizedValue = validateNumberForType(valueType, value, `${label}.value`);
  return [rawOffset, valueType, normalizedValue];
}

function extractOpsEntries(ops, label) {
  if (ops === undefined || ops === null) return [];
  if (typeof ops === 'string' || typeof ops[Symbol.iterator] !== 'function') throw new TypeError(`${label}: ops must be an iterable`);
  const out = [];
  let i = 0;
  for (const op of ops) {
    const l = `${label}[${i++}]`;
    if (!op || typeof op !== 'object') throw new TypeError(`${l}: op must be array or object`);
    const code = Array.isArray(op) ? op[0] : (op.op !== undefined ? op.op : (op.opcode !== undefined ? op.opcode : op.type));
    if (code === SET_F32 || code === SET_U32 || code === SET_I32) {
      const bpe = code === SET_F32 ? 4 : 4;
      const off = Array.isArray(op) ? op[1] : (op.byteOffset !== undefined ? op.byteOffset : op.offset !== undefined ? op.offset : (op.index !== undefined ? op.index * bpe : undefined));
      const val = Array.isArray(op) ? op[2] : op.value;
      out.push(normalizePatchEntry([off, code === SET_F32 ? 1 : code === SET_U32 ? 2 : 3, val], l));
    } else if (code === SET_VISIBLE) {
      const off = Array.isArray(op) ? op[1] : (op.byteOffset !== undefined ? op.byteOffset : op.offset);
      const rawVal = Array.isArray(op) ? (op.length >= 3 ? op[2] : 1) : (op.value !== undefined ? op.value : (op.visible !== undefined ? op.visible : 1));
      const val = typeof rawVal === 'boolean' ? (rawVal ? 1 : 0) : rawVal;
      out.push(normalizePatchEntry({ byteOffset: off, valueType: 4, value: val }, l));
    } else if (code === APPLY_STATE_PATCH || code === undefined || code === 'statePatch' || code === 'patch') {
      const table = Array.isArray(op)
        ? (op[1] != null && typeof op[1] !== 'string' && typeof op[1][Symbol.iterator] === 'function' ? op[1] : op[2])
        : (op.patches !== undefined ? op.patches : op.patchTable !== undefined ? op.patchTable : op.table !== undefined ? op.table : op.patch);
      if (!table || typeof table === 'string' || typeof table[Symbol.iterator] !== 'function') {
        throw new TypeError(`${l}: statePatch op requires a patch table`);
      }
      let j = 0;
      for (const entry of table) out.push(normalizePatchEntry(entry, `${l}.table[${j++}]`));
    } else {
      throw new Error(`${l}: unknown slot opcode ${String(code)}`);
    }
  }
  return out;
}

// Build normalized internal template representations and validate cross-field rules.
function normalizeTemplatesInput(input, strings, intern, proofConfig = null) {
  const rawTemplates = input.templates === undefined || input.templates === null ? [] : input.templates;
  if (!Array.isArray(rawTemplates)) throw new TypeError('compileAir1Package: templates must be an array');
  if (rawTemplates.length === 0 && input.allowEmpty !== true) {
    throw new RangeError('compileAir1Package: templates list is empty (pass allowEmpty: true to intentionally build an empty package)');
  }

  const globalStatePatches = normalizeGlobalStates(input);
  const templates = [];
  const seenTemplateKeys = new Set();

  for (let ti = 0; ti < rawTemplates.length; ti += 1) {
    const raw = rawTemplates[ti];
    if (!isPlainObject(raw)) throw new TypeError(`templates[${ti}] must be an object`);
    const label = `templates[${ti}] (${raw.templateSourceId || 'unknown'})`;

    if (typeof raw.templateSourceId !== 'string' || raw.templateSourceId.length === 0) {
      throw new TypeError(`${label}: templateSourceId must be a non-empty string`);
    }
    const templateSourceStrIdx = intern(raw.templateSourceId);

    let variantKeyStrIdx = U32_NONE;
    if (raw.variantKey !== undefined && raw.variantKey !== null) {
      if (typeof raw.variantKey !== 'string') throw new TypeError(`${label}.variantKey must be a string`);
      variantKeyStrIdx = intern(raw.variantKey);
    } else if (raw.variantKeyStrIdx !== undefined) {
      variantKeyStrIdx = assertU32(raw.variantKeyStrIdx, `${label}.variantKeyStrIdx`);
    }

    const shapeKey = raw.componentShapeKey !== undefined ? raw.componentShapeKey : null;
    const shapeSig = raw.componentShapeSignature !== undefined ? raw.componentShapeSignature : (raw.signature !== undefined ? raw.signature : null);
    if (shapeKey !== null && typeof shapeKey !== 'string') throw new TypeError(`${label}.componentShapeKey must be a string`);
    if (shapeSig !== null && typeof shapeSig !== 'string') throw new TypeError(`${label}.componentShapeSignature must be a string`);
    // Shape keys/signatures participate in templateKey hashing only; stored in pool via caller extras if requested.
    const templateKeyStr = `${raw.templateSourceId}#${variantKeyStrIdx === U32_NONE ? '' : raw.variantKey}`;
    if (seenTemplateKeys.has(templateKeyStr)) {
      throw new Error(`${label}: duplicate (templateSourceId, variantKey) pair '${templateKeyStr}'`);
    }
    seenTemplateKeys.add(templateKeyStr);

    const explicitKeyU32 = raw.templateKeyU32 !== undefined ? assertU32(raw.templateKeyU32, `${label}.templateKeyU32`) : fnv1a32Text(templateKeyStr);

    // Nodes / nodeCount normalization.
    let nodeCount;
    let nodesInput = null;
    let firstNodeIndex = 0;
    const layout = raw.templateTypeOrDefaultNodeLayout !== undefined ? raw.templateTypeOrDefaultNodeLayout : raw.layout;
    if (layout !== undefined && layout !== null && typeof layout === 'object') {
      if (Array.isArray(layout.nodes)) nodesInput = layout.nodes;
      else if (layout.nodeCount !== undefined) nodeCount = assertU32(layout.nodeCount, `${label}.nodeCount`);
      if (layout.firstNodeIndex !== undefined) firstNodeIndex = assertU32(layout.firstNodeIndex, `${label}.firstNodeIndex`);
    }
    if (raw.nodes !== undefined && raw.nodes !== null) {
      if (!Array.isArray(raw.nodes)) throw new TypeError(`${label}.nodes must be an array`);
      nodesInput = raw.nodes;
    }
    if (raw.nodeCount !== undefined && raw.nodeCount !== null) {
      const nc = assertU32(raw.nodeCount, `${label}.nodeCount`);
      if (nodesInput && nodesInput.length !== nc) throw new RangeError(`${label}: nodeCount ${nc} disagrees with nodes.length ${nodesInput.length}`);
      nodeCount = nc;
    } else if (nodesInput) {
      nodeCount = nodesInput.length;
    }
    if (raw.skeletonElementCount !== undefined && raw.skeletonElementCount !== null) {
      assertU32(raw.skeletonElementCount, `${label}.skeletonElementCount`);
    }

    const rawSlots = raw.slots === undefined || raw.slots === null ? [] : raw.slots;
    if (!Array.isArray(rawSlots)) throw new TypeError(`${label}.slots must be an array`);
    if (raw.slotCount !== undefined && rawSlots.length !== raw.slotCount) {
      throw new RangeError(`${label}: slotCount ${raw.slotCount} disagrees with slots.length ${rawSlots.length}`);
    }
    if (rawSlots.length > 0xffff) throw new RangeError(`${label}: too many slots (${rawSlots.length} > 65535)`);

    const defaults = normalizeDefaults(raw, label);

    // If a caller supplied fieldByteOffsets layout metadata for synthetic mode, validate it here.
    if (raw.syntheticSlotOffsets !== undefined) {
      if (!Array.isArray(raw.syntheticSlotOffsets) || raw.syntheticSlotOffsets.length !== rawSlots.length) {
        throw new RangeError(`${label}: syntheticSlotOffsets must be an array matching slots.length when provided`);
      }
      for (let si = 0; si < rawSlots.length; si += 1) {
        assertNonNegInt(raw.syntheticSlotOffsets[si], `${label}.syntheticSlotOffsets[${si}]`);
      }
    }

    // Per-view write spans (relative byte offsets within each view's block).
    // For runtime instance buffers: f32 view offset (bytes), u32 view offset (bytes), u16 view offset (bytes).
    const viewSpans = { f32: [], u32: [], u16: [] };
    const occupied = { f32: [], u32: [], u16: [] };
    const slotRecords = [];
    const slotNames = new Set();

    for (let si = 0; si < rawSlots.length; si += 1) {
      const s = rawSlots[si];
      const sl = `${label}.slots[${si}]`;
      if (!isPlainObject(s)) throw new TypeError(`${sl}: slot must be an object`);
      const kindRaw = s.kind !== undefined ? s.kind : (s.type !== undefined ? s.type : s.slotKind);
      const slotKind = normalizeSlotKind(kindRaw, `${sl}.kind`);
      const name = s.name !== undefined ? s.name : `slot_${si}`;
      if (typeof name !== 'string' || name.length === 0) throw new TypeError(`${sl}.name must be a non-empty string`);
      if (slotNames.has(name)) throw new Error(`${label}: duplicate slot name '${name}'`);
      slotNames.add(name);

      const targetType = s.targetType !== undefined
        ? normalizeValueType(s.targetType, `${sl}.targetType`, SLOT_TARGET_TYPES)
        : DEFAULT_TARGET_TYPE_BY_KIND[slotKind];
      if (!SLOT_TARGET_TYPES.includes(targetType)) {
        throw new Error(`${sl}.targetType: unsupported slot targetType code ${targetType} (allowed f32/u32/u16/u8)`);
      }
      const bpe = TARGET_TYPE_BYTES[targetType];
      const rawOffset = s.byteOffset !== undefined ? s.byteOffset
        : s.fieldByteOffset !== undefined ? s.fieldByteOffset : s.fieldByteOffsetInInstanceBlock;
      if (rawOffset === undefined || rawOffset === null) {
        throw new RangeError(`${sl}: missing byteOffset/fieldByteOffset (compiler never guesses missing slot offsets silently)`);
      }
      assertNonNegInt(rawOffset, `${sl}.byteOffset`);
      if (rawOffset > 0xffffffff || rawOffset > MAX_INSTANCE_BLOCK_BYTES - bpe) {
        throw new RangeError(`${sl}: byteOffset ${rawOffset} exceeds max instance block span (${MAX_INSTANCE_BLOCK_BYTES})`);
      }
      if (rawOffset % bpe !== 0) {
        throw new RangeError(`${sl}: byteOffset ${rawOffset} is not ${bpe}-byte aligned for ${TARGET_TYPE_NAMES[targetType]}`);
      }
      if (rawOffset + bpe > MAX_INSTANCE_BLOCK_BYTES) {
        throw new RangeError(`${sl}: slot byte range [${rawOffset}, ${rawOffset + bpe}) out of bounds of max block ${MAX_INSTANCE_BLOCK_BYTES}`);
      }
      const explicitBlockLimit = raw.instanceBlockByteLength !== undefined
        ? assertNonNegInt(raw.instanceBlockByteLength, `${label}.instanceBlockByteLength`)
        : null;
      if (explicitBlockLimit !== null && rawOffset + bpe > explicitBlockLimit) {
        throw new RangeError(`${sl}: slot byte range [${rawOffset}, ${rawOffset + bpe}) out of bounds of instanceBlockByteLength ${explicitBlockLimit}`);
      }

      // Determine instance view bucket for range/overlap checks.
      // Runtime slot view target: visibility defaults to u16/visible, f32/u32/i32/u8 as named.
      const viewKey = targetType === 1 ? 'f32' : (targetType === 4 || targetType === 6) ? 'u16' : 'u32';
      for (const [a, b] of occupied[viewKey]) {
        if (rawOffset < b && rawOffset + bpe > a) {
          throw new RangeError(`${sl}: byteOffset range [${rawOffset}, ${rawOffset + bpe}) overlaps existing slot range [${a}, ${b}) in ${viewKey} view`);
        }
      }
      occupied[viewKey].push([rawOffset, rawOffset + bpe]);
      viewSpans[viewKey].push(rawOffset + bpe);

      let slotFlags = s.flags !== undefined ? s.flags : (s.slotFlags !== undefined ? s.slotFlags : 0);
      assertU32(slotFlags, `${sl}.flags`);
      if (s.intrinsicWidthIsolation === true) slotFlags |= SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION;
      if ((slotFlags & ~SLOT_ALLOWED_FLAGS) !== 0) {
        throw new RangeError(`${sl}.flags 0x${slotFlags.toString(16)} contains unknown slotFlags bits`);
      }
      if ((slotFlags & SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION) !== 0 && slotKind !== 1) {
        throw new Error(`${sl}: INTRINSIC_WIDTH_ISOLATION flag is only valid on text slots`);
      }

      const ownerNodeLocalIndex = s.ownerNodeLocalIndex !== undefined ? assertU32(s.ownerNodeLocalIndex, `${sl}.ownerNodeLocalIndex`) : 0;
      const capacity = s.capacity !== undefined ? assertU32(s.capacity, `${sl}.capacity`) : 1;
      const param0 = s.param0 !== undefined ? assertU32(s.param0, `${sl}.param0`) : 0;
      const param1 = s.param1 !== undefined ? assertU32(s.param1, `${sl}.param1`) : 0;
      const param2 = s.param2 !== undefined ? assertU32(s.param2, `${sl}.param2`) : 0;

      let extFlags = 0;
      let minBits = 0;
      let maxBits = 0;
      let minVal = null;
      let maxVal = null;
      if (s.min !== undefined && s.min !== null) {
        if (typeof s.min !== 'number' || !Number.isFinite(s.min)) throw new TypeError(`${sl}.min must be a finite number`);
        if (!Number.isFinite(Math.fround(s.min))) throw new RangeError(`${sl}.min overflows float32 (${s.min})`);
        extFlags |= EXT_FLAG_HAS_MIN;
        minBits = float32ToBits(s.min);
        minVal = bitsToFloat32(minBits);
      }
      if (s.max !== undefined && s.max !== null) {
        if (typeof s.max !== 'number' || !Number.isFinite(s.max)) throw new TypeError(`${sl}.max must be a finite number`);
        if (!Number.isFinite(Math.fround(s.max))) throw new RangeError(`${sl}.max overflows float32 (${s.max})`);
        extFlags |= EXT_FLAG_HAS_MAX;
        maxBits = float32ToBits(s.max);
        maxVal = bitsToFloat32(maxBits);
      }
      if (minVal !== null && maxVal !== null && minVal > maxVal) {
        throw new RangeError(`${sl}: min ${s.min} exceeds max ${s.max}`);
      }

      slotRecords.push({
        row: [slotKind, ownerNodeLocalIndex, rawOffset, capacity, slotFlags, param0, param1, param2],
        extRow: [intern(name), targetType, extFlags, minBits, maxBits],
        name,
        slotKind,
        targetType,
        byteOffset: rawOffset,
        byteLength: bpe,
        ownerNodeLocalIndex,
        capacity,
        flags: slotFlags,
        param0,
        param1,
        param2,
        min: minVal,
        max: maxVal,
      });
    }

    if (nodesInput) {
      for (let ni = 0; ni < nodesInput.length; ni += 1) {
        const n = nodesInput[ni];
        if (n && typeof n === 'object' && !Array.isArray(n)) {
          if (n.parentLocalIndex !== undefined && n.parentLocalIndex !== null && n.parentLocalIndex !== U32_NONE && n.parentLocalIndex >= nodeCount) {
            throw new RangeError(`${label}.nodes[${ni}].parentLocalIndex out of bounds`);
          }
        }
      }
    }

    // Explicit string pool byte-range overlap guard (top-level or per-template stringPoolByteRange).
    const stringPoolRange = raw.stringPoolByteRange !== undefined ? raw.stringPoolByteRange : input.stringPoolByteRange;
    if (stringPoolRange !== undefined && stringPoolRange !== null) {
      const spr = stringPoolRange;
      if (!isPlainObject(spr) || !Number.isInteger(spr.byteOffset) || spr.byteOffset < 0 || !Number.isInteger(spr.byteLength) || spr.byteLength < 0) {
        throw new TypeError(`${label}.stringPoolByteRange must be { byteOffset >= 0, byteLength >= 0 }`);
      }
      for (const sr of slotRecords) {
        const a0 = sr.byteOffset;
        const a1 = sr.byteOffset + sr.byteLength;
        const b0 = spr.byteOffset;
        const b1 = spr.byteOffset + spr.byteLength;
        if (a0 < b1 && a1 > b0) {
          throw new RangeError(`${label}: slot '${sr.name}' byteOffset range [${a0}, ${a1}) overlaps string pool range [${b0}, ${b1})`);
        }
      }
    }

    // State patches (template-local, or assigned from global ranges when no template statePatches given).
    let stateSpecs = raw.statePatches !== undefined ? raw.statePatches : raw.states;
    if (stateSpecs !== undefined && stateSpecs !== null && !Array.isArray(stateSpecs)) {
      if (typeof stateSpecs === 'object') {
        // Object map { [stateId]: patch } or single state patch object
        if (stateSpecs.stateId !== undefined || stateSpecs.id !== undefined || stateSpecs.patches !== undefined || stateSpecs.ops !== undefined || stateSpecs.entries !== undefined) {
          stateSpecs = [stateSpecs];
        } else {
          stateSpecs = Object.entries(stateSpecs).map(([k, v]) => ({ ...(isPlainObject(v) ? v : { patches: v }), stateId: Number(k) }));
        }
      } else {
        throw new TypeError(`${label}.statePatches must be an array or object`);
      }
    }
    const states = [];
    const seenStateIds = new Set();
    if (Array.isArray(stateSpecs)) {
      for (let si = 0; si < stateSpecs.length; si += 1) {
        states.push(normalizeStateSpec(stateSpecs[si], `${label}.statePatches[${si}]`, si, seenStateIds));
      }
    }

    // Default instance byte spans (for cross-checking slot/patch bounds).
    // Derived from supplied default arrays OR slot offsets within the same view block.
    // In AIR1, f32/u32/u16/u8 default blocks each address their own TypedArray view from index 0.
    // Slot byteOffset / patch slotByteOffsetInPool address the target view block at offset 0 for that type's pool
    // unless template.defaultByteRanges explicitly provides an alternate base. We record max block byte length needed.
    const spanF32 = Math.max(0, defaults.f32.byteLength, ...viewSpans.f32.map((v) => v));
    const spanU32 = Math.max(defaults.u32.byteLength + (defaults.i32 ? defaults.i32.byteLength : 0), ...viewSpans.u32.map((v) => v));
    const spanU16 = Math.max(0, defaults.u16.byteLength, ...viewSpans.u16.map((v) => v));

    templates.push({
      raw,
      templateSourceId: raw.templateSourceId,
      templateSourceStrIdx,
      variantKeyStrIdx,
      variantOfTemplateId: raw.variantOfTemplateId !== undefined && raw.variantOfTemplateId !== null
        ? assertU32(raw.variantOfTemplateId, `${label}.variantOfTemplateId`)
        : U32_NONE,
      nodeCount: nodeCount !== undefined ? nodeCount : 0,
      explicitFirstNodeIndex: firstNodeIndex,
      hasExplicitFirstNodeIndex: raw.firstNodeIndex !== undefined || (layout && typeof layout === 'object' && layout.firstNodeIndex !== undefined),
      nodesInput,
      slots: slotRecords,
      states,
      defaults,
      neededBytes: { f32: spanF32, u32: spanU32, u16: spanU16 },
      flags: assertU32(raw.flags !== undefined ? raw.flags : 0, `${label}.flags`),
      templateKeyU32: explicitKeyU32,
      templateId: raw.templateId !== undefined && raw.templateId !== null && typeof raw.templateId === 'number'
        ? assertU32(raw.templateId, `${label}.templateId`)
        : templateSourceStrIdx,
      componentShapeKey: shapeKey,
      componentShapeSignature: shapeSig,
    });
  }

  return { templates, globalStatePatches };
}

function normalizeGlobalStates(input) {
  const list = input.statePatches !== undefined ? input.statePatches : input.states;
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new TypeError('compileAir1Package: top-level statePatches must be an array');
  const seen = new Set();
  return list.map((s, i) => normalizeStateSpec(s, `statePatches[${i}]`, i, seen));
}

// Walk object references along the current DFS branch to detect cyclic JS object graphs in statePatch specs.
function validateNoStatePatchCycles(rawSpec, label, activeStack) {
  if (!rawSpec || typeof rawSpec !== 'object') return;
  const stack = activeStack || new Set();
  if (stack.has(rawSpec)) {
    throw new Error(`${label}: circular reference detected in statePatch object graph`);
  }
  stack.add(rawSpec);
  for (const key of Object.keys(rawSpec)) {
    const val = rawSpec[key];
    if (val && typeof val === 'object' && key !== 'value') {
      validateNoStatePatchCycles(val, `${label}.${key}`, stack);
    }
  }
  stack.delete(rawSpec);
}

function normalizeStateSpec(spec, label, indexHint, seenStateIds) {
  const isTupleArray = Array.isArray(spec) && spec.every((item) => (
    (Array.isArray(item) && item.length >= 3)
    || (isPlainObject(item) && (item.slotByteOffsetInPool !== undefined || item.byteOffset !== undefined || item.byteOffsetInPool !== undefined) && item.value !== undefined)
  ));
  const norm = Array.isArray(spec) ? { stateId: indexHint, entries: spec } : (isPlainObject(spec) ? spec : null);
  if (!norm) throw new TypeError(`${label}: statePatch must be an object or entry array`);

  const stateId = norm.stateId !== undefined ? assertU32(norm.stateId, `${label}.stateId`)
    : norm.id !== undefined && typeof norm.id === 'number' ? assertU32(norm.id, `${label}.id`) : indexHint;

  if (seenStateIds.has(stateId)) throw new Error(`${label}: duplicate stateId ${stateId} within the same template scope`);
  seenStateIds.add(stateId);

  // Build a cycle-check graph over statePatch objects in the same array via parent-supplied context if available,
  // and always walk object references to detect self/mutual JS object cycles.
  validateNoStatePatchCycles(norm, label);

  let rawEntries = null;
  if (isTupleArray || (Array.isArray(spec))) {
    rawEntries = [];
    for (let i = 0; i < spec.length; i += 1) rawEntries.push(normalizePatchEntry(spec[i], `${label}[${i}]`));
  } else {
    const table = norm.entries !== undefined ? norm.entries
      : norm.patches !== undefined ? norm.patches
        : norm.patchTable !== undefined ? norm.patchTable
          : norm.table !== undefined ? norm.table : undefined;
    if (table !== undefined) {
      if (!Array.isArray(table) && (typeof table !== 'object' || typeof table[Symbol.iterator] !== 'function')) {
        throw new TypeError(`${label}: patch table must be iterable`);
      }
      rawEntries = [];
      let i = 0;
      for (const e of table) rawEntries.push(normalizePatchEntry(e, `${label}.table[${i++}]`));
    } else {
      rawEntries = extractOpsEntries(norm.ops !== undefined ? norm.ops : norm.slotOps, `${label}.ops`);
    }
  }

  // Reject duplicate overlapping writes of differing types to the exact same byte range within one patch?
  // Spec allows full-coverage overwrite patches; keep order as specified (deterministic), do not dedupe silently.

  let dirtyClassMask = norm.dirtyClassMask !== undefined ? assertU32(norm.dirtyClassMask, `${label}.dirtyClassMask`)
    : norm.dirtyClass !== undefined && typeof norm.dirtyClass === 'number' ? assertU32(norm.dirtyClass, `${label}.dirtyClass`)
      : DEFAULT_DIRTY_CLASS_MASK;
  if ((dirtyClassMask & ~DIRTY_CLASS_ALL) !== 0) {
    throw new RangeError(`${label}.dirtyClassMask 0x${dirtyClassMask.toString(16)} contains unknown bits (allowed LAYOUT=1, GEOM=2, FIELD=4)`);
  }

  const flagsAndTransitionSpec = assertU32(
    norm.flagsAndTransitionSpec !== undefined ? norm.flagsAndTransitionSpec
      : norm.transitionSpecId !== undefined ? norm.transitionSpecId
        : norm.flags !== undefined ? norm.flags : 0,
    `${label}.flagsAndTransitionSpec`,
  );

  for (let i = 0; i < rawEntries.length; i += 1) {
    const [off, vt, val] = rawEntries[i];
    if (off + TARGET_TYPE_BYTES[vt] > MAX_INSTANCE_BLOCK_BYTES) {
      throw new RangeError(`${label}.entries[${i}]: byteOffset ${off} exceeds max instance block ${MAX_INSTANCE_BLOCK_BYTES}`);
    }
  }

  return { stateId, entries: rawEntries, dirtyClassMask, flagsAndTransitionSpec };
}

// Extra validation pass over the whole input graph to catch cyclic `ref` links between named/indexed statePatches
// (both template-level and top-level), plus direct JS reference cycles.
function validateStatePatchReferences(input) {
  const nodes = [];
  const keyToNode = new Map();

  const register = (spec, label) => {
    if (!spec || typeof spec !== 'object') return;
    nodes.push({ spec, label, edges: [] });
    if (spec.stateId !== undefined) keyToNode.set(`id:${spec.stateId}`, spec);
    if (spec.id !== undefined && typeof spec.id === 'string') keyToNode.set(`name:${spec.id}`, spec);
    if (spec.key !== undefined && typeof spec.key === 'string') keyToNode.set(`name:${spec.key}`, spec);
    if (spec.name !== undefined && typeof spec.name === 'string') keyToNode.set(`name:${spec.name}`, spec);
  };

  const collectList = (list, label) => {
    if (!list || typeof list !== 'object') return;
    if (Array.isArray(list)) {
      list.forEach((s, i) => {
        const item = isPlainObject(s) ? s : null;
        if (item) register(item, `${label}[${i}]`);
      });
    } else if (isPlainObject(list)) {
      for (const [k, v] of Object.entries(list)) {
        const item = isPlainObject(v) ? v : { patches: v, stateId: Number(k) };
        register(item, `${label}.${k}`);
      }
    }
  };

  collectList(input.statePatches !== undefined ? input.statePatches : input.states, 'statePatches');
  if (Array.isArray(input.templates)) {
    input.templates.forEach((t, ti) => {
      if (!isPlainObject(t)) return;
      collectList(t.statePatches !== undefined ? t.statePatches : t.states, `templates[${ti}].statePatches`);
    });
  }

  const edgesOf = (spec, label) => {
    const out = [];
    const push = (v) => {
      if (v === undefined || v === null) return;
      let target = null;
      if (typeof v === 'number' && Number.isInteger(v)) target = keyToNode.get(`id:${v}`);
      else if (typeof v === 'string') target = keyToNode.get(`name:${v}`) || keyToNode.get(`id:${v}`);
      if (target) out.push(target);
      else if (v && typeof v === 'object') out.push(v);
    };
    if (spec.ref !== undefined) push(spec.ref);
    if (spec.patchRef !== undefined) push(spec.patchRef);
    if (spec.statePatchRef !== undefined) push(spec.statePatchRef);
    if (spec.targetStateId !== undefined && spec.patches === undefined && spec.ops === undefined && spec.entries === undefined) push(spec.targetStateId);
    if (Array.isArray(spec.refs)) spec.refs.forEach(push);
    if (Array.isArray(spec.statePatchRefs)) spec.statePatchRefs.forEach(push);
    if (Array.isArray(spec.includes)) spec.includes.forEach(push);
    // Object-graph self/mutual references inside patches/table/ops fields.
    const REF_KEYS = new Set(['ref', 'patchRef', 'statePatchRef', 'targetStateId', 'refs', 'statePatchRefs', 'includes']);
    const walk = (obj, ancestors, path) => {
      if (!obj || typeof obj !== 'object') return;
      if (ancestors.has(obj)) throw new Error(`${label}: circular reference in statePatch object graph at ${path}`);
      ancestors.add(obj);
      for (const k of Object.keys(obj)) {
        if (k === 'value' || k === 'min' || k === 'max') continue;
        const child = obj[k];
        if (!child || typeof child !== 'object') continue;
        if (REF_KEYS.has(k)) {
          if (Array.isArray(child)) for (const item of child) push(item);
          else push(child);
          continue;
        }
        walk(child, ancestors, `${path}.${k}`);
      }
      ancestors.delete(obj);
    };
    walk(spec, new Set(), label);
    return out;
  };

  const graph = new Map();
  for (const { spec, label } of nodes) graph.set(spec, { label, next: edgesOf(spec, label) });

  const visiting = new Set();
  const visited = new Set();
  const dfs = (spec, trail) => {
    if (visiting.has(spec)) {
      throw new Error(`statePatch circular reference cycle detected: ${[...trail, spec].map((s) => (graph.get(s) ? graph.get(s).label : String(s.stateId || '?'))).join(' -> ')}`);
    }
    if (visited.has(spec)) return;
    visiting.add(spec);
    const info = graph.get(spec);
    if (info) for (const next of info.next) dfs(next, [...trail, spec]);
    visiting.delete(spec);
    visited.add(spec);
  };
  for (const spec of graph.keys()) dfs(spec, []);
}

export function compileAir1Package(input = {}) {
  if (!isPlainObject(input)) throw new TypeError('compileAir1Package: expected an options object { templates, stringsExtra, hashes }');

  validateStatePatchReferences(input);

  const hashes = input.hashes || {};
  const schemaHash = normalizeHash(hashes.schemaHash !== undefined ? hashes.schemaHash : input.schemaHash, DEFAULT_SCHEMA_HASH, 'hashes.schemaHash');
  const engineHash = normalizeHash(hashes.engineHash !== undefined ? hashes.engineHash : input.engineHash, DEFAULT_ENGINE_HASH, 'hashes.engineHash');
  const fontProfileHash = normalizeHash(hashes.fontProfileHash !== undefined ? hashes.fontProfileHash : input.fontProfileHash, DEFAULT_FONT_PROFILE_HASH, 'hashes.fontProfileHash');

  const formatVersion = input.formatVersion === undefined ? FORMAT_VERSION : input.formatVersion;
  if (!Number.isInteger(formatVersion) || formatVersion <= 0 || formatVersion > 0xffff) {
    throw new RangeError(`compileAir1Package: invalid formatVersion ${String(formatVersion)}`);
  }

  const strings = [];
  const stringMap = new Map();
  const intern = (s) => {
    if (typeof s !== 'string') throw new TypeError(`internString: expected string, got ${typeof s}`);
    if (containsCodeMarker(s)) {
      throw new Error(`internString: refusing to intern JS code-like text into pure-data AIR1 string pool (len=${s.length})`);
    }
    if (stringMap.has(s)) return stringMap.get(s);
    const idx = strings.length;
    strings.push(s);
    stringMap.set(s, idx);
    return idx;
  };

  for (const extra of normalizeStringList(input.stringsExtra !== undefined ? input.stringsExtra : input.strings, 'stringsExtra')) {
    intern(extra);
  }

  const proofConfig = resolveIntrinsicWidthProofConfig(input);
  const { templates, globalStatePatches } = normalizeTemplatesInput(input, strings, intern, proofConfig);
  const templateCount = templates.length;

  // Resolve template ranges for slots, states, nodes, defaults.
  // Emit sections in deterministic ascending sectionType order.
  const slotRows = [];
  const slotExtRows = [];
  const stateDirRows = [];
  const stateMetaRows = [];
  const opsWriter = new ByteWriter(Math.max(256, 64 * 16));
  const nodeRows = [];
  const drawRows = [];

  // For default pools: when any template supplies per-template defaults/slots, allocate contiguous per-template blocks.
  // Each typed pool (f32, u32, u16, u8) is indexed by byte offset within that TypedArray's own view for slots/patches.
  // Therefore slot byteOffsets and statePatch slotByteOffsetInPool are relative to EACH template's own default block start
  // in the corresponding view pool ONLY IF block start is 0; in AIR1 slots use fieldByteOffsetInInstanceBlock (block-local).
  // To let M27 loader slice default blocks without offset translation, we give each template a contiguous block whose
  // length is max(defaultArrayByteLength, maxSlotOrPatchByteEndInThatView), and record [byteOffset, byteLength] in SEC_TEMPLATE_EXT.
  // Slots and patches inside that template address offsets [0, blockByteLength) relative to the block start (docs/02 §7.2).
  const poolChunks = { f32: [], u32: [], u16: [], u8: [] };
  const poolByteCursor = { f32: 0, u32: 0, u16: 0, u8: 0 };
  const templateBlockRanges = [];
  const templateRanges = [];

  const patchSpans = { f32: 0, u32: 0, u16: 0, u8: 0 };
  const computePatchSpans = (entries, spans) => {
    for (const [off, vt] of entries) {
      const bpe = TARGET_TYPE_BYTES[vt];
      const k = vt === 1 ? 'f32' : vt === 4 || vt === 6 ? 'u16' : vt === 5 ? 'u8' : 'u32';
      if (off + bpe > spans[k]) spans[k] = off + bpe;
    }
  };

  let globalCursor = 0;
  let nodeCursor = 0;

  const appendStateToGlobal = (state, label) => {
    const entryByteOffset = opsWriter.length;
    if (entryByteOffset % 16 !== 0) throw new Error(`${label}: internal ops writer offset not 16-byte aligned`);
    const w = opsWriter;
    for (const [off, vt, val] of state.entries) {
      w.u32(off).u32(vt);
      const valueStart = w.length;
      const bpe = TARGET_TYPE_BYTES[vt];
      for (let pad = 0; pad < bpe; pad += 1) w.u8(0);
      const dv = new DataView(w.bytes.buffer, w.bytes.byteOffset, w.bytes.byteLength);
      writeValueByType(dv, valueStart, vt, val);
      for (let pad = bpe; pad < 8; pad += 1) w.u8(0);
    }
    stateDirRows.push([entryByteOffset, state.entries.length, state.dirtyClassMask, state.flagsAndTransitionSpec]);
    stateMetaRows.push([state.stateId, 0]);
  };

  const allGlobalStates = [...globalStatePatches];
  const hasPerTemplateStates = templates.some((t) => t.states.length > 0 || (t.raw.statePatches != null || t.raw.states != null));

  let globalStateRecords = [];
  if (!hasPerTemplateStates && allGlobalStates.length > 0) {
    globalStateRecords = allGlobalStates;
  } else if (hasPerTemplateStates && allGlobalStates.length > 0) {
    throw new Error('compileAir1Package: provide either top-level statePatches (global) or per-template statePatches, not both (global patches would be silently dropped)');
  }

  for (let ti = 0; ti < templateCount; ti += 1) {
    const t = templates[ti];
    const label = `templates[${ti}]`;

    // Assign slot ranges.
    const firstSlotIndex = slotRows.length;
    for (const sr of t.slots) {
      slotRows.push(sr.row);
      slotExtRows.push(sr.extRow);
    }
    const slotCount = t.slots.length;

    // Assign state ranges.
    let statePatchStart = 0;
    let statePatchCount = 0;
    const templatePatchSpans = { f32: 0, u32: 0, u16: 0, u8: 0 };
    if (hasPerTemplateStates) {
      statePatchStart = stateDirRows.length;
      for (const st of t.states) {
        appendStateToGlobal(st, `${label}.statePatch(stateId=${st.stateId})`);
        computePatchSpans(st.entries, templatePatchSpans);
      }
      statePatchCount = stateDirRows.length - statePatchStart;
    } else if (globalStateRecords.length > 0) {
      const explicitStart = t.raw.statePatchStart;
      const explicitCount = t.raw.statePatchCount !== undefined ? t.raw.statePatchCount : t.raw.stateCount;
      const count = explicitCount !== undefined ? assertU32(explicitCount, `${label}.statePatchCount`) : (templateCount === 1 ? globalStateRecords.length : 0);
      const start = explicitStart !== undefined ? assertU32(explicitStart, `${label}.statePatchStart`) : (templateCount === 1 ? 0 : globalCursor);
      if (start + count > globalStateRecords.length) throw new RangeError(`${label}: global statePatch range [${start}, ${start + count}) exceeds global states ${globalStateRecords.length}`);
      statePatchStart = start;
      statePatchCount = count;
      globalCursor = start + count;
      for (let k = 0; k < count; k += 1) computePatchSpans(globalStateRecords[start + k].entries, templatePatchSpans);
    }

    // Nodes: emit rows per template when any template supplies nodes, nodeCount>0, or global input.nodes is present.
    const hasGlobalNodes = Array.isArray(input.nodes) && input.nodes.length > 0;
    const hasAnyTemplateNodes = templates.some((tpl) => tpl.nodesInput !== null);
    if (hasGlobalNodes && hasAnyTemplateNodes) {
      throw new Error('compileAir1Package: provide either top-level input.nodes with per-template firstNodeIndex/nodeCount, or per-template t.nodes arrays, not both');
    }
    let firstNodeIndex = 0;
    let nodeCount = t.nodeCount;
    if (t.nodesInput) {
      firstNodeIndex = nodeRows.length;
      for (let ni = 0; ni < t.nodesInput.length; ni += 1) {
        nodeRows.push(normalizeNodeRecord(t.nodesInput[ni], intern, `${label}.nodes[${ni}]`, t.nodeCount));
      }
      nodeCount = t.nodesInput.length;
    } else if (hasGlobalNodes) {
      const explicitFirst = t.raw.firstNodeIndex !== undefined ? assertU32(t.raw.firstNodeIndex, `${label}.firstNodeIndex`) : nodeCursor;
      const explicitCount = t.raw.nodeCount !== undefined ? assertU32(t.raw.nodeCount, `${label}.nodeCount`) : (templateCount === 1 ? input.nodes.length : 0);
      if (explicitFirst + explicitCount > input.nodes.length) throw new RangeError(`${label}: node range out of bounds of input.nodes`);
      firstNodeIndex = explicitFirst;
      nodeCount = explicitCount;
      nodeCursor = explicitFirst + explicitCount;
      nodeRows.length = Math.max(nodeRows.length, input.nodes.length);
    } else if (t.nodeCount > 0) {
      firstNodeIndex = nodeRows.length;
      for (let ni = 0; ni < t.nodeCount; ni += 1) {
        nodeRows.push([ni === 0 ? U32_NONE : 0, intern('div'), intern(''), 0, 0, 0, 0, NODE_FLAG_PLACEHOLDER]);
      }
      nodeCount = t.nodeCount;
    } else {
      firstNodeIndex = nodeRows.length;
      nodeCount = 0;
    }

    // Defaults & block ranges per TypedArray pool (f32, u32, u16, u8).
    // Ensure default arrays cover slot/patch extents within their respective view so instance clone blocks
    // have enough elements for applySlotOps on that view.
    const def = t.defaults;
    const f32Arr = new Float32Array(Math.max(Math.ceil(def.f32.length), Math.ceil(templatePatchSpans.f32 / 4), ...t.slots.filter((s) => s.targetType === 1).map((s) => Math.ceil((s.byteOffset + s.byteLength) / 4)), 0));
    f32Arr.set(def.f32);
    // Also write explicit defaults[i].byteOffset if slots specify defaultValue.
    // Each slot is routed to its OWN view pool exactly once (targetType -> view).
    for (let si = 0; si < t.slots.length; si += 1) {
      const sr = t.slots[si];
      const rawSlot = t.raw.slots[si];
      if (rawSlot && rawSlot.defaultValue !== undefined && rawSlot.defaultValue !== null && sr.targetType === 1) {
        writeSlotDefaultIntoArray(f32Arr, sr.byteOffset, sr.targetType, rawSlot.defaultValue, `${label}.slots[${si}].defaultValue`, 'f32');
      }
    }

    const i32Extra = def.i32 || new Int32Array(0);
    const u32Arr = new Uint32Array(Math.max(Math.ceil(def.u32.length) + i32Extra.length, Math.ceil(templatePatchSpans.u32 / 4), ...t.slots.filter((s) => s.targetType === 2 || s.targetType === 3).map((s) => Math.ceil((s.byteOffset + s.byteLength) / 4)), 0));
    u32Arr.set(def.u32, 0);
    if (i32Extra.length) u32Arr.set(new Uint32Array(i32Extra.buffer, i32Extra.byteOffset, i32Extra.length), def.u32.length);
    for (let si = 0; si < t.slots.length; si += 1) {
      const sr = t.slots[si];
      const rawSlot = t.raw.slots[si];
      if (rawSlot && rawSlot.defaultValue !== undefined && rawSlot.defaultValue !== null && (sr.targetType === 2 || sr.targetType === 3)) {
        writeSlotDefaultIntoArray(u32Arr, sr.byteOffset, sr.targetType, rawSlot.defaultValue, `${label}.slots[${si}].defaultValue`, 'u32');
      }
    }

    const u16Arr = new Uint16Array(Math.max(def.u16.length, Math.ceil(templatePatchSpans.u16 / 2), ...t.slots.filter((s) => s.targetType === 4 || s.targetType === 6).map((s) => Math.ceil((s.byteOffset + s.byteLength) / 2)), 0));
    u16Arr.set(def.u16);
    for (let si = 0; si < t.slots.length; si += 1) {
      const sr = t.slots[si];
      const rawSlot = t.raw.slots[si];
      if (rawSlot && rawSlot.defaultValue !== undefined && rawSlot.defaultValue !== null && (sr.targetType === 4 || sr.targetType === 6)) {
        writeSlotDefaultIntoArray(u16Arr, sr.byteOffset, sr.targetType, rawSlot.defaultValue, `${label}.slots[${si}].defaultValue`, 'u16');
      }
    }

    const u8Arr = new Uint8Array(Math.max(def.u8.length, Math.ceil(templatePatchSpans.u8), ...t.slots.filter((s) => s.targetType === 5).map((s) => Math.ceil((s.byteOffset + s.byteLength))), 0));
    u8Arr.set(def.u8);
    for (let si = 0; si < t.slots.length; si += 1) {
      const sr = t.slots[si];
      const rawSlot = t.raw.slots[si];
      if (rawSlot && rawSlot.defaultValue !== undefined && rawSlot.defaultValue !== null && sr.targetType === 5) {
        writeSlotDefaultIntoArray(u8Arr, sr.byteOffset, sr.targetType, rawSlot.defaultValue, `${label}.slots[${si}].defaultValue`, 'u8');
      }
    }

    // Hard-bound enforcement: when a template explicitly provides a default array for a TypedArray view or an
    // explicit instanceBlockByteLength, every slot and statePatch write into that view must fit inside it.
    const hardLimitFor = (viewKey) => {
      if (t.raw.instanceBlockByteLength !== undefined) {
        return assertNonNegInt(t.raw.instanceBlockByteLength, `${label}.instanceBlockByteLength`);
      }
      if (def.provided[viewKey]) {
        const arr = viewKey === 'f32' ? def.f32 : viewKey === 'u32' ? def.u32 : viewKey === 'u16' ? def.u16 : def.u8;
        if (viewKey === 'u32' && def.i32) return def.u32.byteLength + def.i32.byteLength;
        return arr.byteLength;
      }
      return null;
    };

    const checkEntriesFitView = (entries, viewKey, bpeMatch) => {
      const limit = hardLimitFor(viewKey);
      if (limit === null) return;
      for (const [off, vt] of entries) {
        if (!bpeMatch.includes(vt)) continue;
        const wLen = TARGET_TYPE_BYTES[vt];
        if (off + wLen > limit) {
          throw new RangeError(`${label} statePatch entry [offset=${off}, +${wLen}B ${TARGET_TYPE_NAMES[vt]}] out of bounds of explicit default block byteLength ${limit}`);
        }
      }
    };

    for (const st of t.states) {
      checkEntriesFitView(st.entries, 'f32', [1]);
      checkEntriesFitView(st.entries, 'u32', [2, 3]);
      checkEntriesFitView(st.entries, 'u16', [4, 6]);
      checkEntriesFitView(st.entries, 'u8', [5]);
    }
    if (!hasPerTemplateStates && globalStateRecords.length > 0) {
      const assigned = globalStateRecords.slice(statePatchStart, statePatchStart + statePatchCount);
      for (const st of assigned) {
        checkEntriesFitView(st.entries, 'f32', [1]);
        checkEntriesFitView(st.entries, 'u32', [2, 3]);
        checkEntriesFitView(st.entries, 'u16', [4, 6]);
        checkEntriesFitView(st.entries, 'u8', [5]);
      }
    }
    for (const sr of t.slots) {
      const pk = sr.targetType === 1 ? 'f32' : sr.targetType === 4 ? 'u16' : sr.targetType === 5 ? 'u8' : 'u32';
      const limit = hardLimitFor(pk);
      if (limit !== null && sr.byteOffset + sr.byteLength > limit) {
        throw new RangeError(`${label}.slots '${sr.name}' byteOffset ${sr.byteOffset} (+${sr.byteLength}B) exceeds explicit default block byteLength ${limit} for ${pk} view`);
      }
    }

    const ranges = {
      f32: [poolByteCursor.f32, f32Arr.byteLength],
      u32: [poolByteCursor.u32, u32Arr.byteLength],
      u16: [poolByteCursor.u16, u16Arr.byteLength],
      u8: [poolByteCursor.u8, u8Arr.byteLength],
    };
    poolByteCursor.f32 += f32Arr.byteLength;
    poolByteCursor.u32 += u32Arr.byteLength;
    poolByteCursor.u16 += u16Arr.byteLength;
    poolByteCursor.u8 += u8Arr.byteLength;
    poolChunks.f32.push(f32Arr);
    poolChunks.u32.push(u32Arr);
    poolChunks.u16.push(u16Arr);
    poolChunks.u8.push(u8Arr);
    templateBlockRanges.push(ranges);

    const templateFlags = (t.flags | (t.raw.slotOffsetsMode === 'synthetic-layout-v1' ? TEMPLATE_FLAG_SYNTHETIC_SLOTS : 0)) >>> 0;
    templateRanges.push({
      templateKeyU32: t.templateKeyU32,
      templateId: t.templateId,
      templateSourceStrIdx: t.templateSourceStrIdx,
      variantKeyStrIdx: t.variantKeyStrIdx,
      variantOfTemplateId: t.variantOfTemplateId,
      nodeCount,
      firstNodeIndex,
      slotCount,
      firstSlotIndex,
      flags: templateFlags,
      statePatchStart,
      statePatchCount,
      ranges,
    });
  }

  // Append global statePatch entries that were not already emitted per template.
  if (!hasPerTemplateStates) {
    for (let i = 0; i < allGlobalStates.length; i += 1) {
      appendStateToGlobal(allGlobalStates[i], `statePatches[${i}]`);
    }
  }

  // Global input.nodes rows: populate in place when templates referenced global ranges.
  if (Array.isArray(input.nodes) && input.nodes.length > 0 && nodeRows.length < input.nodes.length) {
    nodeRows.length = input.nodes.length;
  }
  if (Array.isArray(input.nodes) && input.nodes.length > 0) {
    for (let i = 0; i < input.nodes.length; i += 1) {
      const row = normalizeNodeRecord(input.nodes[i], intern, `nodes[${i}]`, input.nodes.length);
      nodeRows[i] = row;
    }
    for (const tr of templateRanges) {
      if (tr.firstNodeIndex + tr.nodeCount > nodeRows.length) {
        throw new RangeError(`SEC_NODES range [${tr.firstNodeIndex}, ${tr.firstNodeIndex + tr.nodeCount}) exceeds node count ${nodeRows.length}`);
      }
    }
  }

  // Draw plan (explicit drawPlan / drawCommands input or per-template drawPlan).
  const rawDrawPlan = input.drawPlan !== undefined ? input.drawPlan : input.drawCommands;
  if (rawDrawPlan !== undefined && rawDrawPlan !== null) {
    if (!Array.isArray(rawDrawPlan)) throw new TypeError('compileAir1Package: drawPlan must be an array');
    let prevLocalOrder = -Infinity;
    for (let i = 0; i < rawDrawPlan.length; i += 1) {
      const d = rawDrawPlan[i];
      const dl = `drawPlan[${i}]`;
      let row;
      let localOrder = i;
      if (Array.isArray(d) || ArrayBuffer.isView(d)) {
        if (d.length < 4) throw new RangeError(`${dl}: tuple requires 4 u32 values`);
        row = Array.from(d.slice(0, 4), (v, k) => assertU32(v, `${dl}[${k}]`));
      } else if (isPlainObject(d)) {
        row = [
          assertU32(d.ownerSlotLocalIdx !== undefined ? d.ownerSlotLocalIdx : 0, `${dl}.ownerSlotLocalIdx`),
          assertU32(d.primOrTexMode !== undefined ? d.primOrTexMode : 0, `${dl}.primOrTexMode`),
          assertU32(d.instanceByteOffsetInDrawPool !== undefined ? d.instanceByteOffsetInDrawPool : 0, `${dl}.instanceByteOffsetInDrawPool`),
          assertU32(d.defaultParamRowOrHint !== undefined ? d.defaultParamRowOrHint : 0, `${dl}.defaultParamRowOrHint`),
        ];
        if (d.localOrder !== undefined) localOrder = assertU32(d.localOrder, `${dl}.localOrder`);
      } else {
        throw new TypeError(`${dl}: must be tuple or object`);
      }
      if (localOrder < prevLocalOrder) throw new RangeError(`${dl}: drawPlan localOrder must be non-decreasing`);
      prevLocalOrder = localOrder;
      drawRows.push(row);
    }
  }

  const concatTyped = (Ctor, chunks) => {
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Ctor(total);
    let pos = 0;
    for (const c of chunks) { out.set(c, pos); pos += c.length; }
    return out;
  };

  const poolF32 = concatTyped(Float32Array, poolChunks.f32);
  const poolU32 = concatTyped(Uint32Array, poolChunks.u32);
  const poolU16 = concatTyped(Uint16Array, poolChunks.u16);
  const poolU8 = concatTyped(Uint8Array, poolChunks.u8);

  // envBind: default single row of 8 u32 zeros (bindFlags=0 -> logical px geometry reusable across DPR).
  let envBindRows = [[0, 0, 0, 0, 0, 0, 0, 0]];
  if (input.envBind !== undefined && input.envBind !== null) {
    if (!Array.isArray(input.envBind)) throw new TypeError('envBind must be an array of 8-u32 rows');
    envBindRows = input.envBind.map((row, i) => {
      if (!Array.isArray(row) || row.length !== 8) throw new RangeError(`envBind[${i}] must have 8 u32 values`);
      return row.map((v, k) => {
        if (k >= 1 && k <= 6 && typeof v === 'number' && !Number.isInteger(v)) {
          if (!Number.isFinite(v)) throw new RangeError(`envBind[${i}][${k}]: expected finite float32 number, got ${String(v)}`);
          if (!Number.isFinite(Math.fround(v))) throw new RangeError(`envBind[${i}][${k}]: float32 value overflows float32 (${v})`);
          return float32ToBits(v);
        }
        return assertU32(v, `envBind[${i}][${k}]`);
      });
    });
    for (let i = 0; i < envBindRows.length; i += 1) {
      if (envBindRows[i][7] !== 0) throw new Error(`envBind[${i}].reserved must be 0`);
    }
  }

  let intrinsicProofs = null;
  let intrinsicProofSummary = null;
  if (proofConfig.enabled) {
    const proofRun = applyIntrinsicWidthProofs({
      input,
      proofConfig,
      templates,
      templateRanges,
      slotRows,
      nodeRows,
      strings,
    });
    intrinsicProofs = proofRun.intrinsicProofs;
    intrinsicProofSummary = proofRun.intrinsicProofSummary;
  }

  const tplU32 = new Uint32Array(templateCount * 8);
  const tplExtU32 = new Uint32Array(templateCount * 12);
  for (let i = 0; i < templateCount; i += 1) {
    const r = templateRanges[i];
    tplU32.set([r.templateSourceStrIdx, r.variantKeyStrIdx, r.variantOfTemplateId, r.nodeCount, r.firstNodeIndex, r.slotCount, r.firstSlotIndex, r.flags], i * 8);
    tplExtU32.set([
      r.templateKeyU32, r.templateId, r.statePatchStart, r.statePatchCount,
      r.ranges.f32[0], r.ranges.f32[1], r.ranges.u32[0], r.ranges.u32[1],
      r.ranges.u16[0], r.ranges.u16[1], r.ranges.u8[0], r.ranges.u8[1],
    ], i * 12);
  }

  const u32Bytes = (arr) => bytesOfTypedArray(arr);
  const sections = [
    { sectionType: SEC_ENV_BIND, flags: 0, elementStride: 32, elementCount: envBindRows.length, bytes: u32Bytes(Uint32Array.from(envBindRows.flat())) },
    buildStringsSection(strings, SEC_STRINGS, 0),
    { sectionType: SEC_TEMPLATES, flags: 0, elementStride: 32, elementCount: templateCount, bytes: u32Bytes(tplU32) },
    { sectionType: SEC_SLOTS, flags: 0, elementStride: 32, elementCount: slotRows.length, bytes: u32Bytes(Uint32Array.from(slotRows.flat())) },
    { sectionType: SEC_STATE_PATCH_DIR, flags: 0, elementStride: 16, elementCount: stateDirRows.length, bytes: u32Bytes(Uint32Array.from(stateDirRows.flat())) },
    { sectionType: SEC_STATE_PATCH_OPS, flags: 0, elementStride: 16, elementCount: opsWriter.length / 16, bytes: opsWriter.toUint8Array() },
    { sectionType: SEC_STYLE_POOL_F32, flags: 0, elementStride: 4, elementCount: poolF32.length, bytes: u32Bytes(new Uint32Array(poolF32.buffer, poolF32.byteOffset, poolF32.length)) },
    { sectionType: SEC_STYLE_POOL_U32, flags: 0, elementStride: 4, elementCount: poolU32.length, bytes: u32Bytes(poolU32) },
    { sectionType: SEC_STYLE_POOL_U16, flags: 0, elementStride: 2, elementCount: poolU16.length, bytes: bytesOfTypedArray(poolU16) },
    { sectionType: SEC_STYLE_POOL_U8, flags: 0, elementStride: 1, elementCount: poolU8.length, bytes: poolU8 },
    { sectionType: SEC_TEMPLATE_EXT, flags: 0, elementStride: 48, elementCount: templateCount, bytes: u32Bytes(tplExtU32) },
    { sectionType: SEC_SLOT_META_EXT, flags: 0, elementStride: 20, elementCount: slotExtRows.length, bytes: u32Bytes(Uint32Array.from(slotExtRows.flat())) },
    { sectionType: SEC_STATE_META_EXT, flags: 0, elementStride: 8, elementCount: stateMetaRows.length, bytes: u32Bytes(Uint32Array.from(stateMetaRows.flat())) },
  ];

  if (nodeRows.length > 0 || (templateCount > 0 && templates.some((t) => t.raw.nodeCount !== undefined || (t.raw.layout && typeof t.raw.layout === 'object')))) {
    sections.push({ sectionType: SEC_NODES, flags: 0, elementStride: 32, elementCount: nodeRows.length, bytes: u32Bytes(Uint32Array.from(nodeRows.flat())) });
  }
  if (rawDrawPlan !== undefined || drawRows.length > 0) {
    sections.push({ sectionType: SEC_DRAW_PLAN, flags: 0, elementStride: 16, elementCount: drawRows.length, bytes: u32Bytes(Uint32Array.from(drawRows.flat())) });
  }

  sections.sort((a, b) => a.sectionType - b.sectionType);

  const containerFlags = assertU32(input.flags !== undefined ? input.flags : (CONTAINER_FLAG_HAS_ENV_BIND), 'flags');
  if ((containerFlags & ~CONTAINER_ALLOWED_FLAGS) !== 0) {
    throw new RangeError(`compileAir1Package: unknown container flags 0x${containerFlags.toString(16)}`);
  }

  const arrayBuffer = buildContainer({
    sections,
    formatVersion,
    flags: containerFlags,
    schemaHash,
    engineHash,
    fontProfileHash,
  });

  const resultBytes = new Uint8Array(arrayBuffer);
  // Self-verify before returning so no malformed package ever leaves compileAir1Package silently.
  verifyCompiledPackage(resultBytes, {
    expected: { schemaHash, engineHash, fontProfileHash },
  });

  if (proofConfig.enabled) {
    // Attach audit metadata as non-enumerable properties on the returned ArrayBuffer (AIR1 bytes unchanged).
    Object.defineProperty(arrayBuffer, 'intrinsicProofs', {
      value: intrinsicProofs,
      enumerable: false,
      writable: false,
      configurable: true,
    });
    Object.defineProperty(arrayBuffer, 'intrinsicProofSummary', {
      value: intrinsicProofSummary,
      enumerable: false,
      writable: false,
      configurable: true,
    });
  }

  return arrayBuffer;
}

/**
 * Same compilation as compileAir1Package(input), with intrinsic-width proof enabled by default,
 * returning plain JS { arrayBuffer, intrinsicProofs, intrinsicProofSummary } for callers that prefer
 * destructuring over reading non-enumerable metadata on the ArrayBuffer.
 */
export function compileAir1PackageWithIntrinsicProof(input = {}) {
  if (!isPlainObject(input)) throw new TypeError('compileAir1PackageWithIntrinsicProof: expected an options object');
  const merged = { ...input };
  if (merged.intrinsicWidthProof === undefined && (!isPlainObject(merged.options) || merged.options.intrinsicWidthProof === undefined)) {
    merged.intrinsicWidthProof = true;
  }
  const arrayBuffer = compileAir1Package(merged);
  return {
    arrayBuffer,
    intrinsicProofs: arrayBuffer.intrinsicProofs || [],
    intrinsicProofSummary: arrayBuffer.intrinsicProofSummary || null,
  };
}

function writeSlotDefaultIntoArray(arr, byteOffset, targetType, value, label, expectedView) {
  const check = (cond, msg) => { if (!cond) throw new RangeError(`${label}: ${msg}`); };
  if (expectedView === 'f32') {
    check(targetType === 1, `defaultValue for targetType ${targetType} cannot be placed in f32 pool via defaultValue helper`);
    arr[byteOffset / 4] = validateNumberForType(1, value, label);
  } else if (expectedView === 'u32') {
    check(targetType === 2 || targetType === 3, `targetType ${targetType} not u32/i32`);
    arr[byteOffset / 4] = validateNumberForType(targetType, value, label) >>> 0;
  } else if (expectedView === 'u16') {
    check(targetType === 4 || targetType === 6, `targetType ${targetType} not u16/i16`);
    const v = validateNumberForType(targetType, value, label);
    arr[byteOffset / 2] = v < 0 ? v + 0x10000 : v;
  } else if (expectedView === 'u8') {
    check(targetType === 5, `targetType ${targetType} not u8`);
    arr[byteOffset] = validateNumberForType(5, value, label);
  }
}

function normalizeNodeRecord(node, intern, label, templateNodeCount) {
  if (Array.isArray(node) || ArrayBuffer.isView(node)) {
    if (node.length !== 8) throw new RangeError(`${label}: node tuple must have 8 u32 values`);
    return Array.from(node, (v, k) => assertU32(v, `${label}[${k}]`));
  }
  if (!isPlainObject(node)) throw new TypeError(`${label}: node must be an object or 8-tuple`);
  const parentLocalIndex = node.parentLocalIndex === undefined || node.parentLocalIndex === null
    ? U32_NONE : (node.parentLocalIndex === -1 ? U32_NONE : assertU32(node.parentLocalIndex, `${label}.parentLocalIndex`));
  if (parentLocalIndex !== U32_NONE && parentLocalIndex >= templateNodeCount) {
    throw new RangeError(`${label}.parentLocalIndex ${parentLocalIndex} out of range [0, ${templateNodeCount})`);
  }
  const tagStrIdx = node.tagStrIdx !== undefined ? assertU32(node.tagStrIdx, `${label}.tagStrIdx`) : intern(node.tag !== undefined ? String(node.tag) : '');
  const staticClassListStrIdx = node.staticClassListStrIdx !== undefined ? assertU32(node.staticClassListStrIdx, `${label}.staticClassListStrIdx`)
    : intern(node.staticClasses !== undefined ? (Array.isArray(node.staticClasses) ? node.staticClasses.join(' ') : String(node.staticClasses)) : (node.staticClassList !== undefined ? String(node.staticClassList) : ''));
  const childStartIndex = assertU32(node.childStartIndex !== undefined ? node.childStartIndex : 0, `${label}.childStartIndex`);
  const childCount = assertU32(node.childCount !== undefined ? node.childCount : 0, `${label}.childCount`);
  const firstSlotLocalIdx = assertU32(node.firstSlotLocalIdx !== undefined ? node.firstSlotLocalIdx : 0, `${label}.firstSlotLocalIdx`);
  const slotLocalCount = assertU32(node.slotLocalCount !== undefined ? node.slotLocalCount : 0, `${label}.slotLocalCount`);
  const nodeFlags = assertU32(node.nodeFlags !== undefined ? node.nodeFlags : (node.flags !== undefined ? node.flags : 0), `${label}.nodeFlags`);
  return [parentLocalIndex, tagStrIdx, staticClassListStrIdx, childStartIndex, childCount, firstSlotLocalIdx, slotLocalCount, nodeFlags];
}

const FIXED_SECTION_LAYOUTS = [
  ['SEC_ENV_BIND', SEC_ENV_BIND, 32, 8, true],
  ['SEC_TEMPLATES', SEC_TEMPLATES, 32, 8, true],
  ['SEC_NODES', SEC_NODES, 32, 8, false],
  ['SEC_SLOTS', SEC_SLOTS, 32, 8, true],
  ['SEC_DRAW_PLAN', SEC_DRAW_PLAN, 16, 4, false],
  ['SEC_STATE_PATCH_DIR', SEC_STATE_PATCH_DIR, 16, 4, true],
  ['SEC_STATE_PATCH_OPS', SEC_STATE_PATCH_OPS, 16, 4, true],
  ['SEC_STYLE_POOL_F32', SEC_STYLE_POOL_F32, 4, 1, true],
  ['SEC_STYLE_POOL_U32', SEC_STYLE_POOL_U32, 4, 1, true],
  ['SEC_STYLE_POOL_U16', SEC_STYLE_POOL_U16, 2, 1, true],
  ['SEC_STYLE_POOL_U8', SEC_STYLE_POOL_U8, 1, 1, true],
  ['SEC_TEMPLATE_EXT', SEC_TEMPLATE_EXT, 48, 12, true],
  ['SEC_SLOT_META_EXT', SEC_SLOT_META_EXT, 20, 5, true],
  ['SEC_STATE_META_EXT', SEC_STATE_META_EXT, 8, 2, true],
];

function rangesOverlap(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && aEnd > bStart;
}

function assertRangeInside(start, length, total, label) {
  if (!Number.isInteger(start) || !Number.isInteger(length) || start < 0 || length < 0 || start > total || length > total - start) {
    throw new RangeError(`${label}: byte range [${start}, ${start + length}) is out of bounds (limit ${total})`);
  }
}

function poolKeyForValueType(vt) {
  if (vt === 1) return 'f32';
  if (vt === 2 || vt === 3) return 'u32';
  if (vt === 4 || vt === 6) return 'u16';
  if (vt === 5) return 'u8';
  return null;
}

// Pure read-back verifier for AIR1 packages produced by compileAir1Package.
// Verifies container magic/version/alignment/hashes, UTF-16 string pool encoding, section strides,
// per-slot fieldByteOffset & statePatch entry bounds (against both global pool byte length and the
// owning template's default block byte length), string indices, and zero padding.
export function verifyCompiledPackage(source, options = {}) {
  if (!IS_LITTLE_ENDIAN) throw new Error('verifyCompiledPackage: host must be little-endian');
  const opts = options || {};
  const raw = asUint8Array(source);
  if (raw.byteLength % 4 !== 0) throw new RangeError(`verifyCompiledPackage: total byteLength ${raw.byteLength} must be a multiple of 4`);

  // Always copy into a freshly allocated, exact-sized, offset-0 ArrayBuffer. This avoids both host-alignment
  // issues (viewF32/viewU32 require absolute %4==0) and Node Buffer slab sub-view buffers containing foreign bytes.
  const alignedBytes = new Uint8Array(raw.byteLength);
  alignedBytes.set(raw);
  const ab = alignedBytes.buffer;

  const container = openContainer(ab, { expectedVersion: opts.expectedVersion === undefined ? FORMAT_VERSION : opts.expectedVersion });
  const label = 'verifyCompiledPackage';
  if (container.magic !== MAGIC) throw new Error(`${label}: bad magic ${container.magic}`);
  if (readU16(container.bytes, 26) !== 0) throw new Error(`${label}: header reserved field must be 0`);
  if ((container.flags & ~CONTAINER_ALLOWED_FLAGS) !== 0) throw new Error(`${label}: unknown container flags 0x${container.flags.toString(16)}`);
  if (container.headerSize !== align4(FIXED_HEADER_SIZE + container.sectionCount * SECTION_DIRECTORY_ENTRY_SIZE)) {
    throw new Error(`${label}: headerSize ${container.headerSize} mismatch for sectionCount ${container.sectionCount}`);
  }

  const expected = opts.expected || opts;
  for (const key of ['schemaHash', 'engineHash', 'fontProfileHash']) {
    const exp = expected[key];
    if (exp !== undefined && exp !== null) {
      const expVal = typeof exp === 'string' ? normalizeHash(exp, 0, key) : exp;
      assertU32(expVal, `expected.${key}`);
      if (container[key] !== expVal) {
        throw new Error(`${label}: ${key} mismatch (header=0x${container[key].toString(16)} expected=0x${expVal.toString(16)})`);
      }
    }
  }
  if (opts.requireNonZeroHashes !== false) {
    // schemaHash is required non-zero for schema-bound packages; engineHash/fontProfileHash are allowed to be 0 if caller opted in.
    if (container.schemaHash === 0) throw new Error(`${label}: schemaHash must be non-zero`);
  }

  const byType = new Map();
  const secIndexByType = new Map();
  for (const sec of container.sections) {
    if (sec.byteOffset % 4 !== 0) throw new Error(`${label}: section ${sec.sectionType} byteOffset not 4-byte aligned`);
    if (sec.byteLength === 0 && (sec.byteOffset > raw.byteLength || (sec.byteOffset + sec.byteLength) % 4 !== 0)) {
      throw new Error(`${label}: section ${sec.sectionType} empty range invalid`);
    }
    if (byType.has(sec.sectionType)) {
      throw new Error(`${label}: duplicate sectionType 0x${sec.sectionType.toString(16)}`);
    }
    byType.set(sec.sectionType, sec);
    secIndexByType.set(sec.sectionType, sec.index);
  }

  // Reject unknown or reserved-only section types (0x0009 etc.).
  const knownTypes = new Set(EMIT_SECTION_ORDER);
  for (const t of byType.keys()) {
    if (!knownTypes.has(t)) throw new Error(`${label}: unexpected sectionType 0x${t.toString(16)} (reserved or unknown)`);
  }

  // Padding bytes (header-to-first-section, inter-section gaps, tail) must all be zero.
  const nonEmpty = container.sections.filter((s) => s.byteLength > 0).slice().sort((a, b) => a.byteOffset - b.byteOffset);
  const bytesView = container.bytes;
  const checkZeroRange = (start, end, why) => {
    for (let p = start; p < end; p += 1) {
      if (bytesView[p] !== 0) throw new Error(`${label}: non-zero padding byte at ${p} (${why})`);
    }
  };
  checkZeroRange(container.headerSize, nonEmpty.length > 0 ? nonEmpty[0].byteOffset : bytesView.byteLength, 'header-to-body');
  for (let i = 1; i < nonEmpty.length; i += 1) {
    const prevEnd = nonEmpty[i - 1].byteOffset + nonEmpty[i - 1].byteLength;
    checkZeroRange(prevEnd, nonEmpty[i].byteOffset, `gap before section ${nonEmpty[i].sectionType}`);
  }
  if (nonEmpty.length > 0) checkZeroRange(nonEmpty[nonEmpty.length - 1].byteOffset + nonEmpty[nonEmpty.length - 1].byteLength, bytesView.byteLength, 'tail padding');

  for (const [name, type, stride, words, required] of FIXED_SECTION_LAYOUTS) {
    const sec = byType.get(type);
    if (!sec) {
      if (required) throw new Error(`${label}: missing required section ${name} (0x${type.toString(16)})`);
      continue;
    }
    if (sec.elementStride !== stride) throw new Error(`${label}: ${name} elementStride ${sec.elementStride} != ${stride}`);
    if (sec.byteLength !== sec.elementCount * stride) {
      throw new Error(`${label}: ${name} byteLength ${sec.byteLength} != elementCount ${sec.elementCount} * stride ${stride}`);
    }
    if (words > 1 && sec.byteLength % 4 !== 0) throw new Error(`${label}: ${name} byteLength not multiple of 4`);
  }

  // String pool via container.mjs format.
  const stringsSec = byType.get(SEC_STRINGS);
  if (stringsSec.elementStride !== 0) throw new Error(`${label}: SEC_STRINGS elementStride must be 0`);
  const pool = decodeStringPool(container.viewU8(stringsSec.index), 0);
  const stringCount = pool.offsets.length - 1;
  if (pool.offsets[0] !== 0) throw new Error(`${label}: string pool offsets[0] must be 0`);
  if (pool.offsets[stringCount] !== pool.units.length) throw new Error(`${label}: string pool trailing offset != unitCount`);
  if (stringsSec.elementCount !== stringCount) throw new Error(`${label}: SEC_STRINGS elementCount ${stringsSec.elementCount} != stringCount ${stringCount}`);
  const strings = new Array(stringCount);
  for (let i = 0; i < stringCount; i += 1) strings[i] = getString(pool, i);

  const checkStrIdx = (idx, refLabel) => {
    if (!Number.isInteger(idx) || idx < 0 || idx >= stringCount) {
      throw new RangeError(`${label}: ${refLabel} string index ${idx} out of range [0, ${stringCount})`);
    }
  };

  // statePatch sections.
  const dirU32 = container.viewU32(byType.get(SEC_STATE_PATCH_DIR).index);
  const stateMetaU32 = container.viewU32(byType.get(SEC_STATE_META_EXT).index);
  const opsSec = byType.get(SEC_STATE_PATCH_OPS);
  const opsBytes = container.viewU8(opsSec.index);
  const opsDv = new DataView(opsBytes.buffer, opsBytes.byteOffset, opsBytes.byteLength);
  const stateCount = byType.get(SEC_STATE_PATCH_DIR).elementCount;
  if (byType.get(SEC_STATE_META_EXT).elementCount !== stateCount) {
    throw new Error(`${label}: SEC_STATE_META_EXT count != SEC_STATE_PATCH_DIR count`);
  }

  const states = new Array(stateCount);
  for (let i = 0; i < stateCount; i += 1) {
    const b = i * 4;
    const entryByteOffset = dirU32[b];
    const entryCount = dirU32[b + 1];
    const dirtyClassMask = dirU32[b + 2];
    const flagsAndTransitionSpec = dirU32[b + 3];
    const stateId = stateMetaU32[i * 2];
    if (stateMetaU32[i * 2 + 1] !== 0) throw new Error(`${label}: stateMeta[${i}] reserved must be 0`);
    if ((dirtyClassMask & ~DIRTY_CLASS_ALL) !== 0) throw new Error(`${label}: statePatch[${i}] unknown dirtyClassMask bits`);
    if (entryByteOffset % 16 !== 0) throw new Error(`${label}: statePatch[${i}] entryByteOffset ${entryByteOffset} not 16-byte aligned`);
    assertRangeInside(entryByteOffset, entryCount * 16, opsBytes.byteLength, `${label} statePatch[${i}] ops range`);
    const entries = new Array(entryCount);
    for (let e = 0; e < entryCount; e += 1) {
      const pos = entryByteOffset + e * 16;
      const off = opsDv.getUint32(pos, true);
      const vt = opsDv.getUint32(pos + 4, true);
      if (TARGET_TYPE_BYTES[vt] === undefined) throw new Error(`${label}: statePatch[${i}] entry[${e}] invalid valueType ${vt}`);
      const bpe = TARGET_TYPE_BYTES[vt];
      if (off % bpe !== 0) throw new RangeError(`${label}: statePatch[${i}] entry[${e}] offset ${off} not ${bpe}-byte aligned`);
      if (off + bpe > MAX_INSTANCE_BLOCK_BYTES) throw new RangeError(`${label}: statePatch[${i}] entry[${e}] offset ${off} exceeds max block ${MAX_INSTANCE_BLOCK_BYTES}`);
      for (let k = bpe; k < 8; k += 1) {
        if (opsBytes[pos + 8 + k] !== 0) throw new Error(`${label}: statePatch[${i}] entry[${e}] high reserved bytes not zero`);
      }
      const val = readValueByType(opsDv, pos + 8, vt);
      validateNumberForType(vt, val, `${label} statePatch[${i}] entry[${e}].value`);
      entries[e] = [off, vt, val];
    }
    states[i] = { index: i, stateId, dirtyClassMask, flagsAndTransitionSpec, entryByteOffset, entryCount, entries };
  }

  // Slots.
  const slotsU32 = container.viewU32(byType.get(SEC_SLOTS).index);
  const slotExtU32 = container.viewU32(byType.get(SEC_SLOT_META_EXT).index);
  const slotCount = byType.get(SEC_SLOTS).elementCount;
  if (byType.get(SEC_SLOT_META_EXT).elementCount !== slotCount) {
    throw new Error(`${label}: SEC_SLOT_META_EXT count != SEC_SLOTS count`);
  }
  const slots = new Array(slotCount);
  for (let s = 0; s < slotCount; s += 1) {
    const sb = s * 8;
    const eb = s * 5;
    const slotKind = slotsU32[sb];
    if (slotKind < 1 || slotKind > 5) throw new Error(`${label}: slot[${s}] invalid slotKind ${slotKind}`);
    const slotFlags = slotsU32[sb + 4];
    if ((slotFlags & ~SLOT_ALLOWED_FLAGS) !== 0) throw new Error(`${label}: slot[${s}] unknown slotFlags bits 0x${slotFlags.toString(16)}`);
    const targetType = slotExtU32[eb + 1];
    if (!SLOT_TARGET_TYPES.includes(targetType)) throw new Error(`${label}: slot[${s}] invalid targetType ${targetType}`);
    const bpe = TARGET_TYPE_BYTES[targetType];
    const byteOffset = slotsU32[sb + 2];
    if (byteOffset % bpe !== 0) throw new RangeError(`${label}: slot[${s}] byteOffset ${byteOffset} not ${bpe}-byte aligned`);
    if (byteOffset + bpe > MAX_INSTANCE_BLOCK_BYTES) throw new RangeError(`${label}: slot[${s}] byteOffset ${byteOffset} out of bounds`);
    checkStrIdx(slotExtU32[eb], `slot[${s}].nameStrIdx`);
    const extFlags = slotExtU32[eb + 2];
    if ((extFlags & ~(EXT_FLAG_HAS_MIN | EXT_FLAG_HAS_MAX)) !== 0) throw new Error(`${label}: slot[${s}] unknown extFlags`);
    const min = (extFlags & EXT_FLAG_HAS_MIN) !== 0 ? bitsToFloat32(slotExtU32[eb + 3]) : null;
    const max = (extFlags & EXT_FLAG_HAS_MAX) !== 0 ? bitsToFloat32(slotExtU32[eb + 4]) : null;
    if (min !== null && max !== null && min > max) throw new Error(`${label}: slot[${s}] min > max`);
    slots[s] = {
      index: s,
      slotKind,
      type: SLOT_KIND_NAMES[slotKind],
      ownerNodeLocalIndex: slotsU32[sb + 1],
      byteOffset,
      fieldByteOffset: byteOffset,
      capacity: slotsU32[sb + 3],
      flags: slotFlags,
      param0: slotsU32[sb + 5],
      param1: slotsU32[sb + 6],
      param2: slotsU32[sb + 7],
      name: getString(pool, slotExtU32[eb]),
      targetType: TARGET_TYPE_NAMES[targetType],
      targetTypeCode: targetType,
      min,
      max,
    };
  }

  // Style default pools (also check i32 default ranges).
  const poolSec = {
    f32: byType.get(SEC_STYLE_POOL_F32),
    u32: byType.get(SEC_STYLE_POOL_U32),
    u16: byType.get(SEC_STYLE_POOL_U16),
    u8: byType.get(SEC_STYLE_POOL_U8),
  };
  const poolByteLength = {
    f32: poolSec.f32.byteLength,
    u32: poolSec.u32.byteLength,
    u16: poolSec.u16.byteLength,
    u8: poolSec.u8.byteLength,
  };
  const poolViews = {
    f32: container.viewF32(poolSec.f32.index),
    u32: container.viewU32(poolSec.u32.index),
    u16: container.viewU16(poolSec.u16.index),
    u8: container.viewU8(poolSec.u8.index),
  };

  const tplU32 = container.viewU32(byType.get(SEC_TEMPLATES).index);
  const tplExtU32 = container.viewU32(byType.get(SEC_TEMPLATE_EXT).index);
  const tplCount = byType.get(SEC_TEMPLATES).elementCount;
  if (byType.get(SEC_TEMPLATE_EXT).elementCount !== tplCount) {
    throw new Error(`${label}: SEC_TEMPLATE_EXT count != SEC_TEMPLATES count`);
  }

  const nodesSec = byType.get(SEC_NODES) || null;
  const nodesU32 = nodesSec ? container.viewU32(nodesSec.index) : null;
  const drawSec = byType.get(SEC_DRAW_PLAN) || null;
  const drawU32 = drawSec ? container.viewU32(drawSec.index) : null;

  const templates = new Array(tplCount);
  for (let t = 0; t < tplCount; t += 1) {
    const tb = t * 8;
    const eb = t * 12;
    const templateSourceStrIdx = tplU32[tb];
    const variantKeyStrIdx = tplU32[tb + 1];
    const variantOfTemplateId = tplU32[tb + 2];
    const nodeCount = tplU32[tb + 3];
    const firstNodeIndex = tplU32[tb + 4];
    const slotCountT = tplU32[tb + 5];
    const firstSlotIndex = tplU32[tb + 6];
    const flags = tplU32[tb + 7];

    checkStrIdx(templateSourceStrIdx, `template[${t}].templateSourceStrIdx`);
    if (variantKeyStrIdx !== U32_NONE) checkStrIdx(variantKeyStrIdx, `template[${t}].variantKeyStrIdx`);
    if (variantOfTemplateId !== U32_NONE && variantOfTemplateId >= tplCount) {
      throw new RangeError(`${label}: template[${t}].variantOfTemplateId ${variantOfTemplateId} out of range`);
    }
    if (firstSlotIndex > slotCount || slotCountT > slotCount - firstSlotIndex) {
      throw new RangeError(`${label}: template[${t}] slot range out of bounds`);
    }

    const statePatchStart = tplExtU32[eb + 2];
    const statePatchCount = tplExtU32[eb + 3];
    if (statePatchStart > stateCount || statePatchCount > stateCount - statePatchStart) {
      throw new RangeError(`${label}: template[${t}] statePatch range out of bounds`);
    }

    if (nodesSec) {
      if (firstNodeIndex > nodesSec.elementCount || nodeCount > nodesSec.elementCount - firstNodeIndex) {
        throw new RangeError(`${label}: template[${t}] node range out of bounds`);
      }
      for (let n = 0; n < nodeCount; n += 1) {
        const nb = (firstNodeIndex + n) * 8;
        const parentLocal = nodesU32[nb];
        const childStart = nodesU32[nb + 3];
        const childCountN = nodesU32[nb + 4];
        if (parentLocal !== U32_NONE && (parentLocal >= nodeCount || parentLocal >= n)) throw new RangeError(`${label}: node parentLocalIndex ${parentLocal} out of range (must precede child n=${n})`);
        if (childStart > nodeCount || childCountN > nodeCount - childStart) throw new RangeError(`${label}: node[${n}] child range [${childStart}, ${childStart + childCountN}) out of bounds`);
        for (let c = 0; c < childCountN; c += 1) {
          if (nodesU32[(firstNodeIndex + childStart + c) * 8] !== n) {
            throw new RangeError(`${label}: node[${n}] childStartIndex/childCount inconsistent with child parentLocalIndex`);
          }
        }
        checkStrIdx(nodesU32[nb + 1], `template[${t}].node[${n}].tagStrIdx`);
        checkStrIdx(nodesU32[nb + 2], `template[${t}].node[${n}].staticClassListStrIdx`);
      }
    } else if (nodeCount > 0 && firstNodeIndex !== 0) {
      // nodeCount without SEC_NODES: allowed only when firstNodeIndex is 0 (metadata-only nodeCount),
      // but when SEC_NODES is absent require nodeCount ranges to start at 0 per template without overlap confusion.
      throw new RangeError(`${label}: template[${t}] has non-zero firstNodeIndex ${firstNodeIndex} without SEC_NODES section`);
    }

    const blockRanges = {
      f32: [tplExtU32[eb + 4], tplExtU32[eb + 5]],
      u32: [tplExtU32[eb + 6], tplExtU32[eb + 7]],
      u16: [tplExtU32[eb + 8], tplExtU32[eb + 9]],
      u8: [tplExtU32[eb + 10], tplExtU32[eb + 11]],
    };
    for (const k of ['f32', 'u32', 'u16', 'u8']) {
      const [off, len] = blockRanges[k];
      const bpe = k === 'f32' || k === 'u32' ? 4 : k === 'u16' ? 2 : 1;
      if (off % bpe !== 0 || len % bpe !== 0) throw new RangeError(`${label}: template[${t}] default ${k} range unaligned`);
      assertRangeInside(off, len, poolByteLength[k], `${label} template[${t}] default ${k} block`);
    }

    const limits = {
      f32: blockRanges.f32[1] > 0 ? blockRanges.f32[1] : poolByteLength.f32,
      u32: blockRanges.u32[1] > 0 ? blockRanges.u32[1] : poolByteLength.u32,
      u16: blockRanges.u16[1] > 0 ? blockRanges.u16[1] : poolByteLength.u16,
      u8: blockRanges.u8[1] > 0 ? blockRanges.u8[1] : poolByteLength.u8,
    };

    const tSlots = [];
    const seenSlotNames = new Set();
    for (let i = 0; i < slotCountT; i += 1) {
      const s = firstSlotIndex + i;
      const meta = slots[s];
      if (seenSlotNames.has(meta.name)) throw new Error(`${label}: template[${t}] duplicate slot name '${meta.name}'`);
      seenSlotNames.add(meta.name);
      if (nodeCount > 0 && meta.ownerNodeLocalIndex >= nodeCount) {
        throw new RangeError(`${label}: template[${t}] slot[${s}] ownerNodeLocalIndex ${meta.ownerNodeLocalIndex} out of range [0, ${nodeCount})`);
      }
      const pk = poolKeyForValueType(meta.targetTypeCode);
      const limit = limits[pk];
      if (meta.byteOffset > limit || meta.byteOffset + TARGET_TYPE_BYTES[meta.targetTypeCode] > limit) {
        throw new RangeError(`${label}: template[${t}] slot[${s}] byteOffset ${meta.byteOffset} (+${TARGET_TYPE_BYTES[meta.targetTypeCode]}B) out of bounds of template ${pk} block ${limit} bytes`);
      }
      tSlots.push(meta);
    }

    const tStates = [];
    const seenStateIds = new Set();
    for (let i = 0; i < statePatchCount; i += 1) {
      const idx = statePatchStart + i;
      const st = states[idx];
      if (seenStateIds.has(st.stateId)) throw new Error(`${label}: template[${t}] duplicate stateId ${st.stateId}`);
      seenStateIds.add(st.stateId);
      for (let e = 0; e < st.entries.length; e += 1) {
        const [off, vt] = st.entries[e];
        const pk = poolKeyForValueType(vt);
        const limit = limits[pk];
        if (off > limit || off + TARGET_TYPE_BYTES[vt] > limit) {
          throw new RangeError(`${label}: template[${t}] statePatch stateId=${st.stateId} entry[${e}] offset ${off} out of bounds of template ${pk} block ${limit} bytes`);
        }
      }
      tStates.push(st);
    }

    const slicePool = (k, Ctor) => {
      const [off, len] = blockRanges[k];
      return poolViews[k].subarray(off / Ctor.BYTES_PER_ELEMENT, (off + len) / Ctor.BYTES_PER_ELEMENT);
    };

    const tNodes = [];
    if (nodesSec) {
      for (let n = 0; n < nodeCount; n += 1) {
        const nb = (firstNodeIndex + n) * 8;
        tNodes.push({
          parentLocalIndex: nodesU32[nb] === U32_NONE ? null : nodesU32[nb],
          parentLocalIndexRaw: nodesU32[nb],
          tagStrIdx: nodesU32[nb + 1],
          tag: getString(pool, nodesU32[nb + 1]),
          staticClassListStrIdx: nodesU32[nb + 2],
          staticClasses: getString(pool, nodesU32[nb + 2]),
          childStartIndex: nodesU32[nb + 3],
          childCount: nodesU32[nb + 4],
          firstSlotLocalIdx: nodesU32[nb + 5],
          slotLocalCount: nodesU32[nb + 6],
          nodeFlags: nodesU32[nb + 7],
        });
      }
    }

    templates[t] = {
      templateIndex: t,
      templateId: tplExtU32[eb + 1],
      templateKeyU32: tplExtU32[eb],
      templateSourceStrIdx,
      templateSourceId: getString(pool, templateSourceStrIdx),
      variantKeyStrIdx,
      variantKey: variantKeyStrIdx === U32_NONE ? null : getString(pool, variantKeyStrIdx),
      variantOfTemplateId: variantOfTemplateId === U32_NONE ? null : variantOfTemplateId,
      nodeCount,
      firstNodeIndex,
      slotCount: slotCountT,
      firstSlotIndex,
      flags,
      syntheticSlotOffsets: (flags & TEMPLATE_FLAG_SYNTHETIC_SLOTS) !== 0,
      statePatchStart,
      statePatchCount,
      defaultByteRanges: blockRanges,
      defaultF32: slicePool('f32', Float32Array),
      defaultU32: slicePool('u32', Uint32Array),
      defaultU16: slicePool('u16', Uint16Array),
      defaultU8: slicePool('u8', Uint8Array),
      slots: tSlots,
      statePatches: tStates,
      nodes: tNodes,
    };
  }

  const drawPlan = [];
  if (drawSec) {
    for (let i = 0; i < drawSec.elementCount; i += 1) {
      const owner = drawU32[i * 4];
      if (slotCount > 0 && owner >= slotCount) throw new RangeError(`${label}: drawPlan[${i}] ownerSlotLocalIdx ${owner} out of range`);
      drawPlan.push({
        ownerSlotLocalIdx: owner,
        primOrTexMode: drawU32[i * 4 + 1],
        instanceByteOffsetInDrawPool: drawU32[i * 4 + 2],
        defaultParamRowOrHint: drawU32[i * 4 + 3],
      });
    }
  }

  const envSec = byType.get(SEC_ENV_BIND);
  const envBind = [];
  if (envSec) {
    const envU32 = container.viewU32(envSec.index);
    for (let i = 0; i < envSec.elementCount; i += 1) {
      const row = Array.from(envU32.subarray(i * 8, i * 8 + 8));
      if (row[7] !== 0) throw new Error(`${label}: envBind[${i}].reserved must be 0`);
      envBind.push(row);
    }
  }

  return {
    valid: true,
    magic: container.magic,
    formatVersion: container.formatVersion,
    headerSize: container.headerSize,
    flags: container.flags,
    schemaHash: container.schemaHash,
    engineHash: container.engineHash,
    fontProfileHash: container.fontProfileHash,
    sectionCount: container.sectionCount,
    byteLength: raw.byteLength,
    sectionTypes: container.sections.map((s) => s.sectionType),
    sectionTable: container.sections.map((s) => ({
      sectionType: s.sectionType,
      flags: s.flags,
      elementStride: s.elementStride,
      elementCount: s.elementCount,
      byteOffset: s.byteOffset,
      byteLength: s.byteLength,
    })),
    stringCount,
    strings,
    templateCount: tplCount,
    slotCount,
    stateCount,
    totalSlotCount: slotCount,
    totalStatePatchCount: stateCount,
    envBind,
    drawPlan,
    hasDrawPlanSection: Boolean(drawSec),
    templates,
  };
}

// Convenience logical round-trip recompilation helper for tests: convert verifyCompiledPackage output
// back into a compileAir1Package input descriptor without touching non-round-tripped metadata.
export function roundTripDescriptorFromVerified(verified) {
  if (!verified || verified.valid !== true) throw new TypeError('roundTripDescriptorFromVerified: expected verifyCompiledPackage result');
  return {
    templates: verified.templates.map((t) => ({
      templateSourceId: t.templateSourceId,
      variantKey: t.variantKey === null ? undefined : t.variantKey,
      templateId: t.templateId,
      templateKeyU32: t.templateKeyU32,
      variantOfTemplateId: t.variantOfTemplateId === null ? undefined : t.variantOfTemplateId,
      nodeCount: nodesHaveRecords(t) ? undefined : t.nodeCount,
      nodes: nodesHaveRecords(t) ? t.nodes.map((n) => ({
        parentLocalIndex: n.parentLocalIndex,
        tag: n.tag,
        staticClasses: n.staticClasses,
        childStartIndex: n.childStartIndex,
        childCount: n.childCount,
        firstSlotLocalIdx: n.firstSlotLocalIdx,
        slotLocalCount: n.slotLocalCount,
        nodeFlags: n.nodeFlags,
      })) : undefined,
      slots: t.slots.map((s) => ({
        name: s.name,
        kind: s.type,
        byteOffset: s.byteOffset,
        targetType: s.targetType,
        flags: s.flags,
        ownerNodeLocalIndex: s.ownerNodeLocalIndex,
        capacity: s.capacity,
        param0: s.param0,
        param1: s.param1,
        param2: s.param2,
        min: s.min === null ? undefined : s.min,
        max: s.max === null ? undefined : s.max,
      })),
      statePatches: t.statePatches.map((s) => ({
        stateId: s.stateId,
        dirtyClassMask: s.dirtyClassMask,
        flagsAndTransitionSpec: s.flagsAndTransitionSpec,
        entries: s.entries.map((e) => [e[0], e[1], e[2]]),
      })),
      defaultF32: Array.from(t.defaultF32),
      defaultU32: Array.from(t.defaultU32),
      defaultU16: Array.from(t.defaultU16),
      defaultU8: Array.from(t.defaultU8),
      flags: t.flags,
    })),
    drawPlan: verified.hasDrawPlanSection ? verified.drawPlan : undefined,
    envBind: verified.envBind,
    stringsExtra: verified.strings,
    flags: verified.flags,
    hashes: {
      schemaHash: verified.schemaHash,
      engineHash: verified.engineHash,
      fontProfileHash: verified.fontProfileHash,
    },
  };
}

function nodesHaveRecords(t) {
  return Array.isArray(t.nodes) && t.nodes.length > 0 && t.nodes.length === t.nodeCount;
}
