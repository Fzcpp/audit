// Real AIR1 binary package adapter for M35 mountIR prototype.
// Loads AIR1 bytes produced by the real offline compiler (audit/tools/compiler) using
// M27's audit/src/ir-loader (openTemplateDescriptors / openTemplatePackage) and
// audit/src/ir/container.mjs (openContainer / decodeStringPool / getString) for SEC_NODES.
// ZERO JSON.parse on AIR1 bytes, ZERO custom JSON envelope sections.

import {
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

export function decodeAir1WithM27(air1Bytes, adapterOptions = {}) {
  const bytes = normalizeAir1Bytes(air1Bytes);
  const descriptors = openTemplateDescriptors(bytes);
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
    const desc = openTemplatePackage(bytes, { templateIndex: ti });
    const nodes = [];
    for (let ni = 0; ni < desc.nodeCount; ni += 1) {
      const base = (desc.firstNodeIndex + ni) * 8;
      const parentLocalIndex = nodesU32[base];
      const tag = getString(pool, nodesU32[base + 1]);
      const staticClasses = getString(pool, nodesU32[base + 2]);
      const firstSlotLocalIdx = nodesU32[base + 5];
      const slotLocalCount = nodesU32[base + 6];
      const flags = nodesU32[base + 7];
      const explicitBox = adapterOptions.nodeBoxes && adapterOptions.nodeBoxes[ni];
      const box = explicitBox || defaultBoxForNode(ni, tag, desc.nodeCount, adapterOptions);
      nodes.push({
        localIndex: ni,
        tag,
        staticClasses,
        parentLocalIndex: parentLocalIndex === U32_NONE ? null : parentLocalIndex,
        firstSlotLocalIdx,
        slotLocalCount,
        nodeFlags: flags,
        box,
      });
    }
    templates.push({ desc, nodes });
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

  // Palette deterministic per node index
  const palette = [
    [0.18, 0.34, 0.66, 1],
    [0.24, 0.56, 0.84, 1],
    [0.86, 0.62, 0.24, 1],
    [0.32, 0.72, 0.52, 1],
    [0.68, 0.36, 0.78, 1],
    [0.82, 0.34, 0.38, 1],
  ];

  const nodeSlotsFromM27 = nodes.map(() => []);
  for (const mSlot of desc.slots) {
    nodeSlotsFromM27[mSlot.ownerNodeLocalIndex].push(mSlot);
  }

  for (const n of nodes) {
    const mSlots = nodeSlotsFromM27[n.localIndex];
    const isTextTag = n.tag === 'h1' || n.tag === 'h2' || n.tag === 'h3' || n.tag === 'p' || n.tag === 'span' || n.tag === 'i';
    const hasTextSlot = mSlots.some((s) => s.type === 'text');
    const hasProgress = mSlots.some((s) => s.type === 'progress');
    const kind = hasProgress ? 'progress' : (hasTextSlot && (isTextTag || options.renderTextNodes !== false) ? 'text' : (n.tag === 'img' ? 'rect' : 'rect'));

    const nodeDef = {
      id: `n${n.localIndex}_${n.staticClasses || n.tag || 'node'}`,
      kind: 'rect',
      box: n.box.slice(),
      radii: 6,
      color: palette[n.localIndex % palette.length],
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
        color: [0.1, 0.18, 0.34, 1],
        opacity: 1,
        visible: true,
        group: `m27node-${n.localIndex}`,
        slots: [],
      });
      const textSlotInfo = mSlots.find((s) => s.type === 'text');
      const maxChars = options.maxChars || 4;
      const fontSize = options.fontSize || 18;
      nodeDef.kind = 'text';
      nodeDef.text = options.initialTextBySlot && textSlotInfo ? (options.initialTextBySlot[textSlotInfo.name] || '0') : '0';
      nodeDef.fontSize = fontSize;
      nodeDef.charAdvance = options.charAdvance || 14;
      nodeDef.maxChars = maxChars;
      nodeDef.align = 'center';
      nodeDef.textColor = [1, 0.95, 0.72, 1];
    } else if (kind === 'progress') {
      nodeDef.trackColor = [0.1, 0.14, 0.24, 1];
      nodeDef.fillColor = [0.35, 0.86, 0.52, 1];
      nodeDef.progress = mSlots.find((s) => s.type === 'progress') && mSlots.find((s) => s.type === 'progress').min !== null ? 0.5 : 0.5;
    }

    nodeDef.kind = kind;
    prototypeNodes.push(nodeDef);
    const protoNodeIndex = prototypeNodes.length - 1;
    nodeSlotsFromM27[n.localIndex] = { nodeDefIndex: protoNodeIndex, mSlots };
  }

  // Now wire M27 slots to the prototype node indices & InstanceStore fields at exact M27 byteOffsets.
  for (let i = 0; i < nodeSlotsFromM27.length; i += 1) {
    const entry = nodeSlotsFromM27[i];
    if (!entry || Array.isArray(entry)) continue;
    const { nodeDefIndex, mSlots } = entry;
    const nodeDef = prototypeNodes[nodeDefIndex];
    for (const mSlot of mSlots) {
      if (mSlot.type === 'text') {
        // Bind contentFieldName to a u32 field at EXACT M27 byteOffset.
        let contentFieldName;
        if (mSlot.byteOffset === 0) {
          contentFieldName = 'content';
          if (!fields.some((f) => f.name === 'content')) fields.push({ name: 'content', type: 'u32', byteOffset: 0, default: 0 });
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
        if (mSlot.byteOffset === 0) fieldName = `m27_progress_off0_${i}`;
        const existing = fields.find((f) => f.name === fieldName);
        if (!existing) fields.push({ name: fieldName, type: 'f32', byteOffset: mSlot.byteOffset, default: nodeDef.progress });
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

export function normalizeAir1Bundle(air1Bytes, options = {}) {
  const decoded = decodeAir1WithM27(air1Bytes, options);
  const templates = {};
  const order = [];
  const selected = options.templateIndices ? options.templateIndices.map((i) => decoded.templates[i]) : decoded.templates;
  selected.forEach((td, idx) => {
    const compiled = materializeM27TemplateAsPrototypeCompiled(td, {
      ...(options.perTemplate && options.perTemplate[td.desc.templateIndex] ? options.perTemplate[td.desc.templateIndex] : options),
      name: (options.names && options.names[idx]) || `air1T${td.desc.templateIndex}`,
    });
    templates[compiled.name] = compiled;
    order.push(compiled.name);
  });
  return {
    format: 'air1-m27-bundle',
    bundleId: options.bundleId || `air1-real-${decoded.byteLength}B`,
    templates,
    order,
    paramRows: { rows: [] },
    air1Meta: {
      byteLength: decoded.byteLength,
      magic: decoded.magic,
      formatVersion: decoded.formatVersion,
      schemaHash: decoded.schemaHash,
      sections: decoded.sections,
      templateCountTotal: decoded.templates.length,
      mountedTemplateNames: order,
      totalSlotsAcrossPackage: decoded.descriptors.reduce((a, d) => a + d.slotCount, 0),
      loader: 'audit/src/ir-loader openTemplateDescriptors/openTemplatePackage',
    },
  };
}

export { openTemplatePackage };
