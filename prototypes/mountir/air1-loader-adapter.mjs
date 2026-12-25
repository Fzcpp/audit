// Real AIR1 binary package adapter for M35 mountIR prototype.
// Loads AIR1 bytes produced by the real offline compiler (audit/tools/compiler) using
// M27's audit/src/ir-loader (openTemplateDescriptors / openTemplatePackage) and
// audit/src/ir/container.mjs (openContainer / decodeStringPool / getString) for SEC_NODES.
// ZERO JSON.parse on AIR1 bytes, ZERO custom JSON envelope sections.

import {
  createValidatedContext,
  openTemplateDescriptors,
  openTemplatePackage,
} from '../../src/ir-loader/index.mjs';
import { openContainer, decodeStringPool, getString } from '../../src/ir/container.mjs';

const SEC_NODES = 0x0004;
const SEC_STRINGS = 0x0002;
const U32_NONE = 0xffffffff;

export function isAir1Source(value) {
  let bytes = null;
  if (value instanceof ArrayBuffer) bytes = new Uint8Array(value, 0, Math.min(4, value.byteLength));
  else if (ArrayBuffer.isView(value)) bytes = new Uint8Array(value.buffer, value.byteOffset, Math.min(4, value.byteLength));
  else return false;
  return bytes.length === 4 && bytes[0] === 0x41 && bytes[1] === 0x49 && bytes[2] === 0x52 && bytes[3] === 0x31;
}

function normalizeAir1Bytes(source) {
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  throw new TypeError('air1: expected Uint8Array or ArrayBuffer');
}

// Shared node colors are frozen so an accidental in-place mutation of one
// node's color/box fails loudly instead of silently polluting every node that
// shares the constant (verified: no in-place color/box mutation in mountir).
const PALETTE = Object.freeze([
  Object.freeze([0.18, 0.34, 0.66, 1]),
  Object.freeze([0.24, 0.56, 0.84, 1]),
  Object.freeze([0.86, 0.62, 0.24, 1]),
  Object.freeze([0.32, 0.72, 0.52, 1]),
  Object.freeze([0.68, 0.36, 0.78, 1]),
  Object.freeze([0.82, 0.34, 0.38, 1]),
]);

const TEXT_TAGS = new Set(['h1', 'h2', 'h3', 'p', 'span', 'i']);
const TEXT_DARK = Object.freeze([0.1, 0.18, 0.34, 1]);
const TEXT_COLOR_FG = Object.freeze([1, 0.95, 0.72, 1]);
const PROGRESS_TRACK = Object.freeze([0.1, 0.14, 0.24, 1]);
const PROGRESS_FILL = Object.freeze([0.35, 0.86, 0.52, 1]);

// Optional structural telemetry for the M268 regression test: when a caller
// passes `adapterOptions._diagnosticCounter` (decode calls) or
// `options._diagnosticCounter` (normalize calls) as `{ decodeCounts,
// normalizeCounts }`, each open/materialize step is tallied by templateIndex
// so tests can prove unselected templates are never opened/materialized.
// Production callers never pass it, so the hot path stays allocation-free.
function bumpCount(counter, bag, index) {
  if (!counter) return;
  const counts = counter[bag];
  counts[index] = (counts[index] || 0) + 1;
}

// M298 validate-once reuse: mountIR callers routinely decode then normalize
// the same byte range in one chain (e2e-assembly, decodeAir1Meta + mountIR),
// which used to re-run the whole-package validation of ir-loader on every
// adapter call. Cache one M272 validatedContext per (buffer, byteOffset,
// byteLength) — exactly the binding ir-loader itself enforces — so repeat
// opens on the identical range reuse the single validation, while clones,
// subranges, and other buffers always miss and validate fresh. The cache is
// a WeakMap keyed by the underlying ArrayBuffer, so entries die with the
// source and never retain user bytes. Failures are never cached. As with
// M272, bytes must not be mutated in place between calls on the same range:
// the token path trusts the creation-time validation while a fresh open
// would re-read the mutated bytes.
const VALIDATED_CONTEXT_CACHE = new WeakMap();
const VALIDATED_CONTEXT_CACHE_MAX_RANGES = 8;

function bumpValidateCount(counter) {
  if (!counter) return;
  counter.validateCounts = (counter.validateCounts || 0) + 1;
}

function getOrCreateValidatedContext(bytes, counter) {
  let ranges = VALIDATED_CONTEXT_CACHE.get(bytes.buffer);
  if (ranges) {
    const token = ranges.get(`${bytes.byteOffset}:${bytes.byteLength}`);
    if (token) return token;
  }
  bumpValidateCount(counter);
  let token;
  try {
    token = createValidatedContext(bytes);
  } catch (err) {
    if (err && typeof err.message === 'string') {
      err.message = err.message.replace(/^createValidatedContext(?=:|\s)/, 'openTemplateDescriptors');
    }
    throw err;
  }
  if (!ranges) {
    ranges = new Map();
    VALIDATED_CONTEXT_CACHE.set(bytes.buffer, ranges);
  }
  if (ranges.size >= VALIDATED_CONTEXT_CACHE_MAX_RANGES) ranges.clear();
  ranges.set(`${bytes.byteOffset}:${bytes.byteLength}`, token);
  return token;
}

function openDescriptorsValidated(bytes, counter) {
  const token = getOrCreateValidatedContext(bytes, counter);
  return openTemplateDescriptors(bytes, { validatedContext: token });
}

// Deterministic visual layout for nodes of an M27 template descriptor, driven by explicit
// style parameters (static M0a-derived AIR1 carries tag skeletons + slot layout, not prebaked CSS boxes).
// When options.styleParams[nodeIndex] or options.nodeBoxWidth/Height is provided it is used;
// otherwise a deterministic flow-box grid derived from node tags/classes is used.
function defaultBoxForNode(nodeIndex, tag, nodeCount, opts) {
  const perRow = opts.columns || 2;
  const cellW = opts.cellW || 140;
  const cellH = opts.cellH || 54;
  const col = nodeIndex % perRow;
  const row = Math.floor(nodeIndex / perRow);
  const isMedia = tag === 'img';
  const isTextTag = tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'p' || tag === 'span' || tag === 'i';
  if (nodeIndex === 0) return [4, 4, Math.min(cellW * perRow, 260), 30];
  return [
    8 + col * cellW,
    40 + row * cellH,
    isMedia ? 48 : (isTextTag ? 104 : 116),
    isMedia ? 36 : 24,
  ];
}

// Public decode contract (pre-M268): ALWAYS return all N templates indexed by
// templateIndex, regardless of adapterOptions.templateIndices. Callers such as
// air1ToLayoutNodes index decoded.templates[ti] for ti in their own
// templateIndices, so a partial decode silently drops templates. Selected-
// template work lives in normalizeAir1Bundle below.
export function decodeAir1WithM27(air1Bytes, adapterOptions = {}) {
  const opts = adapterOptions || {};
  const bytes = normalizeAir1Bytes(air1Bytes);
  const descriptors = openDescriptorsValidated(bytes, opts._diagnosticCounter);
  const container = openContainer(bytes);
  const stringsSec = container.sectionByType(SEC_STRINGS);
  const pool = decodeStringPool(container.viewU8(stringsSec.index));
  const nodesU32 = container.viewU32(container.sectionByType(SEC_NODES).index);

  const templates = [];
  const sections = container.sections.map((s) => ({
    sectionType: `0x${s.sectionType.toString(16).padStart(4, '0')}`,
    elementStride: s.elementStride,
    elementCount: s.elementCount,
    byteOffset: s.byteOffset,
    byteLength: s.byteLength,
  }));

  for (let ti = 0; ti < descriptors.length; ti += 1) {
    bumpCount(opts._diagnosticCounter, 'decodeCounts', ti);
    templates.push({ desc: descriptors[ti], nodes: materializeM27Nodes(descriptors[ti], nodesU32, pool, opts) });
  }

  return {
    byteLength: bytes.byteLength,
    magic: Array.from(bytes.subarray(0, 4)).map((b) => String.fromCharCode(b)).join(''),
    formatVersion: container.formatVersion,
    schemaHash: container.schemaHash,
    sections,
    descriptors,
    templates,
  };
}

function materializeM27Nodes(desc, nodesU32, pool, adapterOptions) {
  const nodes = new Array(desc.nodeCount);
  const nodeBoxes = adapterOptions.nodeBoxes;
  for (let ni = 0; ni < desc.nodeCount; ni += 1) {
    const base = (desc.firstNodeIndex + ni) * 8;
    const parentLocalIndex = nodesU32[base];
    const tag = getString(pool, nodesU32[base + 1]);
    const staticClasses = getString(pool, nodesU32[base + 2]);
    const explicitBox = nodeBoxes && nodeBoxes[ni];
    nodes[ni] = {
      localIndex: ni,
      tag,
      staticClasses,
      parentLocalIndex: parentLocalIndex === U32_NONE ? null : parentLocalIndex,
      firstSlotLocalIdx: nodesU32[base + 5],
      slotLocalCount: nodesU32[base + 6],
      nodeFlags: nodesU32[base + 7],
      box: explicitBox || defaultBoxForNode(ni, tag, desc.nodeCount, adapterOptions),
    };
  }
  return nodes;
}

// Convert M27-decoded template packages into the prototype's compiled template shape while
// binding runtime slots to the EXACT M27 byteOffset (contentFieldOffset for text u32 slots,
// fieldOffset for progress f32 slots, visibleFlag at u16 offset 0 for visibility slots).
export function materializeM27TemplateAsPrototypeCompiled(decodedTemplate, options = {}) {
  const { desc, nodes } = decodedTemplate;
  const name = options.name || `air1T${desc.templateIndex}`;
  const prototypeNodes = [];
  const prototypeSlots = [];
  const fields = [];
  const declaredOffsets = { f32: new Set([0]), u32: new Set(), u16: new Set([0]) };
  // Reserve rect.x0..3 f32 defaults (they auto-allocate elsewhere) and ensure u32 offset 0 maps to 'content'.
  let usedContent0 = false;
  let hasContent0Field = false;
  const progressFieldNames = new Set();

  const nodeSlotsFromM27 = new Array(nodes.length);
  for (let i = 0; i < nodes.length; i += 1) nodeSlotsFromM27[i] = [];
  for (let si = 0; si < desc.slots.length; si += 1) {
    const mSlot = desc.slots[si];
    nodeSlotsFromM27[mSlot.ownerNodeLocalIndex].push(mSlot);
  }

  for (let ni = 0; ni < nodes.length; ni += 1) {
    const n = nodes[ni];
    const mSlots = nodeSlotsFromM27[ni];
    const isTextTag = TEXT_TAGS.has(n.tag);
    let hasTextSlot = false;
    let hasProgress = false;
    let textSlotInfo = null;
    for (let si = 0; si < mSlots.length; si += 1) {
      if (mSlots[si].type === 'text') { hasTextSlot = true; if (!textSlotInfo) textSlotInfo = mSlots[si]; }
      else if (mSlots[si].type === 'progress') hasProgress = true;
    }
    const kind = hasProgress ? 'progress' : (hasTextSlot && (isTextTag || options.renderTextNodes !== false) ? 'text' : 'rect');

    const nodeDef = {
      id: `n${n.localIndex}_${n.staticClasses || n.tag || 'node'}`,
      kind: 'rect',
      box: n.box.slice(),
      radii: 6,
      color: PALETTE[n.localIndex % PALETTE.length],
      opacity: 1,
      visible: true,
      initialProgress: 0.5,
      group: `m27node-${n.localIndex}`,
      slots: [],
      m27: {
        localIndex: n.localIndex,
        tag: n.tag,
        staticClasses: n.staticClasses,
        nodeFlags: n.nodeFlags,
      },
    };

    // Background panel for the node if it has a text slot so the text sits on a legible card surface.
    if (kind === 'text') {
      // Emit background panel as separate node in prototypeNodes with no slots, and text node on top.
      prototypeNodes.push({
        id: `${nodeDef.id}_bg`,
        kind: 'rect',
        box: n.box.slice(),
        radii: 5,
        color: TEXT_DARK,
        opacity: 1,
        visible: true,
        group: `m27node-${n.localIndex}`,
        slots: [],
      });
      const maxChars = options.maxChars || 4;
      const fontSize = options.fontSize || 18;
      nodeDef.kind = 'text';
      nodeDef.text = options.initialTextBySlot && textSlotInfo ? (options.initialTextBySlot[textSlotInfo.name] || '0') : '0';
      nodeDef.fontSize = fontSize;
      nodeDef.charAdvance = options.charAdvance || 14;
      nodeDef.maxChars = maxChars;
      nodeDef.align = 'center';
      nodeDef.textColor = TEXT_COLOR_FG;
    } else if (kind === 'progress') {
      nodeDef.trackColor = PROGRESS_TRACK;
      nodeDef.fillColor = PROGRESS_FILL;
      nodeDef.progress = 0.5;
    }

    nodeDef.kind = kind;
    prototypeNodes.push(nodeDef);
    const nodeDefIndex = prototypeNodes.length - 1;

    // Wire M27 slots to this node and InstanceStore fields at exact M27 byteOffsets.
    for (let si = 0; si < mSlots.length; si += 1) {
      const mSlot = mSlots[si];
      if (mSlot.type === 'text') {
        // Bind contentFieldName to a u32 field at EXACT M27 byteOffset.
        let contentFieldName;
        if (mSlot.byteOffset === 0) {
          contentFieldName = 'content';
          if (!hasContent0Field) { fields.push({ name: 'content', type: 'u32', byteOffset: 0, default: 0 }); hasContent0Field = true; }
          declaredOffsets.u32.add(0);
          usedContent0 = true;
        } else {
          contentFieldName = `m27_u32_${mSlot.byteOffset}`;
          fields.push({ name: contentFieldName, type: 'u32', byteOffset: mSlot.byteOffset, default: 0 });
          declaredOffsets.u32.add(mSlot.byteOffset);
        }
        const widthFieldName = `m27_width_${mSlot.localIndex}`;
        const fixedWidth = nodeDef.box[2];
        fields.push({ name: widthFieldName, type: 'f32', default: fixedWidth });
        const sDef = {
          name: mSlot.name,
          type: 'text',
          fixedWidth,
          maxChars: nodeDef.maxChars,
          initial: nodeDef.text,
          contentFieldName,
          widthFieldName,
        };
        nodeDef.slots.push(sDef);
        prototypeSlots.push({ ...sDef, nodeId: nodeDef.id, nodeIndex: nodeDefIndex, targetByteOffset: mSlot.byteOffset, m27Type: mSlot.type, m27TargetType: mSlot.targetType });
      } else if (mSlot.type === 'progress') {
        let fieldName = `m27_f32_${mSlot.byteOffset}`;
        if (mSlot.byteOffset === 0) fieldName = `m27_progress_off0_${ni}`;
        if (!progressFieldNames.has(fieldName)) {
          progressFieldNames.add(fieldName);
          fields.push({ name: fieldName, type: 'f32', byteOffset: mSlot.byteOffset, default: nodeDef.progress });
        }
        const sDef = {
          name: mSlot.name,
          type: 'progress',
          initial: nodeDef.progress,
          progressFieldName: fieldName,
        };
        nodeDef.slots.push(sDef);
        prototypeSlots.push({ ...sDef, nodeId: nodeDef.id, nodeIndex: nodeDefIndex, targetByteOffset: mSlot.byteOffset, m27Type: mSlot.type, m27TargetType: mSlot.targetType });
      } else if (mSlot.type === 'visibility') {
        // M27 visibility targetType is u16 at byteOffset (0 in M0a -> conventional visibleFlag).
        if (mSlot.byteOffset !== 0) {
          throw new Error(`M27 visibility slot '${mSlot.name}' byteOffset ${mSlot.byteOffset} != 0: prototype visibility slot maps to conventional visibleFlag (offset 0)`);
        }
        const initialVis = options.initialVisibility !== undefined ? Boolean(options.initialVisibility) : true;
        const sDef = { name: mSlot.name, type: 'visibility', initial: initialVis, visibleFieldName: 'visibleFlag' };
        nodeDef.slots.push(sDef);
        prototypeSlots.push({ ...sDef, nodeId: nodeDef.id, nodeIndex: nodeDefIndex, targetByteOffset: mSlot.byteOffset, m27Type: mSlot.type, m27TargetType: mSlot.targetType });
      } else if (mSlot.type === 'image') {
        // image slot stores u32 handle at M27 byteOffset in InstanceStore; render mapping toggles opacity of node panel by state? Keep slot field bound via state/u32 write below.
        // Model as a state-less u32 field written by generic writeField during explicit verification; represented visually as image node frame.
        declaredOffsets.u32.add(mSlot.byteOffset);
        fields.push({ name: `m27_img_${mSlot.byteOffset}`, type: 'u32', byteOffset: mSlot.byteOffset, default: 0 });
      }
    }
  }

  // Build fields list compatible with MountDrawPlan + src/runtime, and hand-constructed runtime descriptor.
  // MountDrawPlan expects compiled.nodes, compiled.slots (with slotMap), and runtimeTemplate.
  const runtimeSlots = [];
  for (const s of prototypeSlots) {
    if (s.type === 'text') {
      runtimeSlots.push({
        name: s.name,
        type: 'text',
        fieldName: s.widthFieldName,
        contentFieldName: s.contentFieldName,
        intrinsicWidthIsolation: true,
      });
    } else if (s.type === 'progress') {
      runtimeSlots.push({ name: s.name, type: 'progress', fieldName: s.progressFieldName });
    } else if (s.type === 'visibility') {
      runtimeSlots.push({ name: s.name, type: 'visibility' });
    }
  }

  const templateId = `air1.m27.${desc.templateId}.${desc.templateSourceStrIdx}.${name}`;
  const componentShapeKey = `air1.m27.${desc.templateKeyU32}`;
  const descriptor = {
    templateId,
    componentShapeKey,
    skeletonElementCount: desc.nodeCount,
    fields,
    slots: runtimeSlots,
  };

  return {
    name,
    templateId,
    componentShapeKey,
    group: `air1-template-${desc.templateIndex}`,
    scissorId: 0,
    scissorRect: null,
    nodes: prototypeNodes,
    slots: prototypeSlots.map((s) => ({
      ...s,
      initialValue: s.initial,
      intrinsicWidthIsolation: s.type === 'text',
      contentFieldName: s.contentFieldName || 'content',
      progressFieldName: s.progressFieldName || null,
    })),
    slotMap: new Map(prototypeSlots.map((s) => [s.name, s])),
    groups: Array.from(new Set(prototypeNodes.map((n) => n.group))),
    descriptor,
    air1Source: {
      templateIndex: desc.templateIndex,
      templateIdU32: desc.templateId,
      templateSourceId: desc.templateSourceId,
      nodeCount: desc.nodeCount,
      slotCount: desc.slotCount,
      stateCount: desc.stateCount,
    },
  };
}

// Keys consumed by normalizeAir1Bundle itself rather than by
// materializeM27TemplateAsPrototypeCompiled; the name-only fast path is only
// valid when options carries nothing beyond these keys (plus templateIndices).
const NORMALIZE_ONLY_OPTION_KEYS = new Set(['templateIndices', 'bundleId', 'names', 'perTemplate', '_diagnosticCounter']);

function hasOnlyNormalizeOptionKeys(options) {
  for (const key of Object.keys(options)) {
    if (!NORMALIZE_ONLY_OPTION_KEYS.has(key)) return false;
  }
  return true;
}

export function normalizeAir1Bundle(air1Bytes, options = {}) {
  const bytes = normalizeAir1Bytes(air1Bytes);
  const descriptors = openDescriptorsValidated(bytes, options._diagnosticCounter);
  const container = openContainer(bytes);
  const stringsSec = container.sectionByType(SEC_STRINGS);
  const pool = decodeStringPool(container.viewU8(stringsSec.index));
  const nodesU32 = container.viewU32(container.sectionByType(SEC_NODES).index);
  const sections = container.sections.map((s) => ({
    sectionType: `0x${s.sectionType.toString(16).padStart(4, '0')}`,
    elementStride: s.elementStride,
    elementCount: s.elementCount,
    byteOffset: s.byteOffset,
    byteLength: s.byteLength,
  }));

  // Selected-template decode (M268): reuse descriptors[ti] from the single
  // openTemplateDescriptors validation instead of re-validating the whole
  // package via openTemplatePackage per selected template. descriptors[ti]
  // is structurally identical to openTemplatePackage(bytes, { templateIndex: ti }).
  // options.templateIndices.map preserves the pre-M268 error contract
  // (non-array truthy values throw ".map is not a function"; out-of-range
  // indices surface as TypeError reading 'desc', see entryDesc below).
  const selectedDescs = options.templateIndices
    ? options.templateIndices.map((i) => descriptors[i])
    : descriptors;
  const nameOnlyFastPath = hasOnlyNormalizeOptionKeys(options);
  const templates = {};
  const order = [];
  for (let idx = 0; idx < selectedDescs.length; idx += 1) {
    const entryDesc = selectedDescs[idx];
    // (entry === undefined ? undefined : { desc: entry }).desc keeps the
    // pre-M268 out-of-range TypeError ("reading 'desc'") exactly: base held
    // { desc, nodes } entries and read td.desc on an undefined entry.
    const desc = (entryDesc === undefined ? undefined : { desc: entryDesc }).desc;
    bumpCount(options._diagnosticCounter, 'decodeCounts', desc.templateIndex);
    const td = { desc, nodes: materializeM27Nodes(desc, nodesU32, pool, options) };
    const baseOpts = options.perTemplate && options.perTemplate[desc.templateIndex] ? options.perTemplate[desc.templateIndex] : options;
    const name = (options.names && options.names[idx]) || `air1T${desc.templateIndex}`;
    const materializeOpts = (baseOpts === options && nameOnlyFastPath)
      ? { name }
      : { ...baseOpts, name };
    bumpCount(options._diagnosticCounter, 'normalizeCounts', desc.templateIndex);
    const compiled = materializeM27TemplateAsPrototypeCompiled(td, materializeOpts);
    templates[compiled.name] = compiled;
    order.push(compiled.name);
  }
  return {
    format: 'air1-m27-bundle',
    bundleId: options.bundleId || `air1-real-${bytes.byteLength}B`,
    templates,
    order,
    paramRows: { rows: [] },
    air1Meta: {
      byteLength: bytes.byteLength,
      magic: Array.from(bytes.subarray(0, 4)).map((b) => String.fromCharCode(b)).join(''),
      formatVersion: container.formatVersion,
      schemaHash: container.schemaHash,
      sections,
      templateCountTotal: descriptors.length,
      mountedTemplateNames: order,
      totalSlotsAcrossPackage: descriptors.reduce((a, d) => a + d.slotCount, 0),
      loader: 'audit/src/ir-loader openTemplateDescriptors/openTemplatePackage',
    },
  };
}

export { openTemplatePackage };
