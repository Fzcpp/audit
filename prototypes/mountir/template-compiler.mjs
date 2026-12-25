// Template / AIR1 bundle normalization and slot projection compilation for M35 mountIR.
// Pure ESM (runs in Node and browser); reuses src/runtime/templates.mjs and src/ir/container.mjs.

import {
  computeFieldLayout,
  normalizeTemplateDescriptor,
} from '../../src/runtime/templates.mjs';
import { isAir1Source, normalizeAir1Bundle } from './air1-loader-adapter.mjs';
import { buildGradientSpec, encodeGradientRow } from './batch/param-table.mjs';
import { V_OFFSETS, V_FLOATS } from './batch/instance-layout.mjs';

export const TEMPLATE_SPEC_FORMAT = 'mountir-bundle/1';
export const NODE_KINDS = Object.freeze(['rect', 'ring', 'gradient', 'progress', 'text']);
const NODE_KIND_SET = new Set(NODE_KINDS);

const DEFAULT_RADII = 0;
const WHITE = Object.freeze([1, 1, 1, 1]);
const DEFAULT_NODE_COLOR = Object.freeze([0.2, 0.3, 0.5, 1]);
const DEFAULT_TRACK_COLOR = Object.freeze([0.1, 0.14, 0.22, 1]);
const DEFAULT_FILL_COLOR = Object.freeze([0.2, 0.85, 0.5, 1]);

function finite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label}: expected finite number, got ${value}`);
  }
  return value;
}

// NOTE: when every value is already a finite number these return the caller's
// own array (no copy), so normalized nodes alias raw input box/color arrays.
// No in-place mutation of node box/color exists in mountir today; keep this
// zero-copy shortcut in mind before adding any in-place writes downstream.
function assertBox(box, label) {
  if (!Array.isArray(box) || box.length !== 4) throw new TypeError(`${label}: expected [x, y, w, h]`);
  const x = finite(box[0], `${label}[0]`);
  const y = finite(box[1], `${label}[1]`);
  const w = finite(box[2], `${label}[2]`);
  const h = finite(box[3], `${label}[3]`);
  if (w < 0 || h < 0) throw new RangeError(`${label}: width/height must be >= 0`);
  if (x === box[0] && y === box[1] && w === box[2] && h === box[3]) return box;
  return [x, y, w, h];
}

function assertColor(color, label) {
  if (color === undefined || color === null) return null;
  if (!Array.isArray(color) || color.length !== 4) throw new TypeError(`${label}: expected [r,g,b,a]`);
  const r = finite(color[0], `${label}[0]`);
  const g = finite(color[1], `${label}[1]`);
  const b = finite(color[2], `${label}[2]`);
  const a = finite(color[3], `${label}[3]`);
  if (r === color[0] && g === color[1] && b === color[2] && a === color[3]) return color;
  return [r, g, b, a];
}

function assertNonNegInt(value, label) {
  if (!Number.isInteger(value) || value < 0) throw new RangeError(`${label}: expected non-negative integer, got ${value}`);
  return value;
}

export { isAir1Source };

export function toSerializableBundle(spec) {
  return {
    format: TEMPLATE_SPEC_FORMAT,
    bundleId: spec.bundleId,
    templates: spec.order.map((name) => {
      const t = spec.templates[name];
      return {
        name: t.name,
        templateId: t.templateId,
        componentShapeKey: t.componentShapeKey,
        group: t.group,
        scissorId: t.scissorId,
        scissorRect: t.scissorRect ? t.scissorRect.slice() : null,
        nodes: t.nodes.map((n) => ({ ...n, box: n.box.slice() })),
      };
    }),
  };
}

function normalizeSlotOnNode(rawSlot, node, templateName) {
  if (typeof rawSlot === 'string') {
    throw new TypeError(`template '${templateName}' node '${node.id}': string slot shorthand not supported; pass object`);
  }
  const name = rawSlot.name || (node.kind === 'progress' ? 'progress' : node.id);
  if (typeof name !== 'string' || !name) throw new TypeError('slot name must be a non-empty string');
  const type = rawSlot.type || (node.kind === 'progress' ? 'progress' : 'text');
  if (!['text', 'progress', 'state', 'visibility'].includes(type)) {
    throw new Error(`template '${templateName}' slot '${name}': unsupported slot type '${type}'`);
  }
  if (type === 'progress' && node.kind !== 'progress') {
    throw new Error(`template '${templateName}' slot '${name}': progress slot must be on a kind:'progress' node`);
  }
  if (type === 'text' && node.kind !== 'text') {
    throw new Error(`template '${templateName}' slot '${name}': text slot must be on a kind:'text' node`);
  }

  const slot = {
    name,
    type,
    nodeId: node.id,
    nodeIndex: node.index,
    intrinsicWidthIsolation: false,
    fixedWidth: 0,
    maxChars: node.maxChars || 0,
    initialValue: undefined,
    states: null,
    targets: null,
    widthFieldName: null,
    progressFieldName: null,
    stateFieldName: null,
    targetFields: [],
  };

  if (type === 'text') {
    slot.intrinsicWidthIsolation = true;
    slot.fixedWidth = finite(rawSlot.fixedWidth !== undefined ? rawSlot.fixedWidth : node.box[2], 'slot.fixedWidth');
    slot.initialValue = rawSlot.initial !== undefined ? String(rawSlot.initial) : String(node.text || '');
    slot.widthFieldName = `${name}__width`;
  } else if (type === 'progress') {
    const initial = rawSlot.initial !== undefined ? finite(rawSlot.initial, 'slot.initial') : node.initialProgress;
    if (initial < 0 || initial > 1) throw new RangeError(`progress slot '${name}' initial must be in [0,1]`);
    slot.initialValue = initial;
    slot.progressFieldName = `${name}__progress`;
  } else if (type === 'visibility') {
    slot.initialValue = rawSlot.initial !== undefined ? Boolean(rawSlot.initial) : true;
  } else if (type === 'state') {
    const initial = rawSlot.initial !== undefined ? rawSlot.initial : 0;
    if (!Number.isInteger(initial) || initial < 0) throw new RangeError(`state slot '${name}' initial must be a non-negative integer`);
    slot.initialValue = initial;
    slot.stateFieldName = `${name}__state`;
    if (!Array.isArray(rawSlot.targets) || rawSlot.targets.length === 0) {
      throw new Error(`state slot '${name}' requires non-empty targets array`);
    }
    let stateCount = null;
    slot.targets = rawSlot.targets.map((t, ti) => {
      const targetKind = t.kind;
      if (!['color', 'opacity', 'paramRow', 'width'].includes(targetKind)) {
        throw new Error(`state slot '${name}' target[${ti}]: unsupported kind '${targetKind}'`);
      }
      if (!Array.isArray(t.states) || t.states.length === 0) {
        throw new Error(`state slot '${name}' target[${ti}]: states must be non-empty array`);
      }
      if (stateCount === null) stateCount = t.states.length;
      else if (stateCount !== t.states.length) throw new Error(`state slot '${name}' targets must share stateCount`);
      const targetNodeId = t.node || node.id;
      return {
        nodeId: targetNodeId,
        kind: targetKind,
        states: t.states.slice(),
        fields: [],
      };
    });
    slot.stateCount = stateCount;
    if (initial >= stateCount) throw new RangeError(`state slot '${name}' initial ${initial} >= stateCount ${stateCount}`);
  }
  return slot;
}

function normalizeNode(raw, index, templateName, paramRows) {
  if (!raw || typeof raw !== 'object') throw new TypeError(`template '${templateName}' node[${index}] must be object`);
  const kind = raw.kind || 'rect';
  if (!NODE_KIND_SET.has(kind)) throw new Error(`template '${templateName}' node[${index}]: unsupported kind '${kind}'`);
  const id = raw.id || `node-${index}`;
  // Labels are formatted only when a property is present (box always formats
  // one `node '<id>' box` label), avoiding the pre-M321 eager label strings
  // for default-only nodes; failures still produce identical messages.
  const label = (suffix) => `node '${id}' ${suffix}`;
  const box = assertBox(raw.box, `node '${id}' box`);
  // Field evaluation follows the pre-M321 object-literal order exactly so
  // validation errors and getter reads keep their precedence: group,
  // scissorId, radii, insets, colors, opacities, visible, progress, text,
  // fontSize, charAdvance, align, maxChars, textColor, prototypeTextBlock.
  // Each color-ish raw property is read once here (base also read them once).
  // raw.text is read once and converted once, unlike base which re-read it in
  // the maxChars fallback and called String() again (see M321 getter pin).
  const group = raw.group || 'root';
  const scissorId = assertNonNegInt(raw.scissorId !== undefined ? raw.scissorId : 0, 'scissorId');
  const radii = raw.radii !== undefined ? raw.radii : DEFAULT_RADII;
  const insets = raw.insets !== undefined ? raw.insets : 2;
  const rawColor = raw.color;
  const color = rawColor === undefined || rawColor === null ? DEFAULT_NODE_COLOR : assertColor(rawColor, label('color'));
  const rawTrackColor = raw.trackColor;
  const trackColor = rawTrackColor === undefined || rawTrackColor === null ? DEFAULT_TRACK_COLOR : assertColor(rawTrackColor, label('trackColor'));
  const rawFillColor = raw.fillColor;
  const fillColor = rawFillColor === undefined || rawFillColor === null ? DEFAULT_FILL_COLOR : assertColor(rawFillColor, label('fillColor'));
  const opacity = raw.opacity !== undefined ? finite(raw.opacity, label('opacity')) : 1;
  const visibleOpacity = raw.visibleOpacity !== undefined ? finite(raw.visibleOpacity, label('visibleOpacity')) : 1;
  const visible = raw.visible !== undefined ? Boolean(raw.visible) : true;
  const initialProgress = raw.progress !== undefined ? finite(raw.progress, label('progress')) : 1;
  const rawText = raw.text;
  const text = rawText !== undefined ? String(rawText) : '';
  const fontSize = raw.fontSize !== undefined ? finite(raw.fontSize, label('fontSize')) : 20;
  const charAdvance = raw.charAdvance !== undefined ? finite(raw.charAdvance, label('charAdvance')) : undefined;
  const align = raw.align || 'center';
  const maxChars = raw.maxChars !== undefined ? assertNonNegInt(raw.maxChars, 'maxChars') : Math.max(1, rawText ? text.length : 0);
  const rawTextColor = raw.textColor;
  const textColor = rawTextColor === undefined || rawTextColor === null ? WHITE : assertColor(rawTextColor, label('textColor'));
  const prototypeTextBlock = Boolean(raw.prototypeTextBlock);
  if (initialProgress < 0 || initialProgress > 1) {
    throw new RangeError(`node '${id}' progress must be in [0,1]`);
  }
  const node = {
    index,
    id,
    kind,
    group,
    scissorId,
    box,
    radii,
    insets,
    color,
    trackColor,
    fillColor,
    opacity,
    visibleOpacity,
    visible,
    initialProgress,
    text,
    fontSize,
    charAdvance,
    align,
    maxChars,
    textColor,
    prototypeTextBlock,
    gradientRow: -1,
    slots: [],
  };

  if (kind === 'gradient') {
    const g = raw.gradient;
    if (!g) throw new Error(`gradient node '${id}' requires gradient spec`);
    const spec = buildGradientSpec({
      angleDeg: g.angleDeg !== undefined ? g.angleDeg : 180,
      box: [box[2], box[3]],
      stops: g.stops,
    });
    node.gradientRow = paramRows.internGradient(spec);
  }

  const rawSlots = [];
  if (raw.slot) rawSlots.push(raw.slot);
  if (Array.isArray(raw.slots)) rawSlots.push(...raw.slots);
  node.slots = rawSlots.map((rs) => normalizeSlotOnNode(rs, node, templateName));
  return node;
}

function resolveParamRowValue(rawValue, paramRows, nodeBox) {
  if (Number.isInteger(rawValue) && rawValue >= 0) return rawValue;
  if (rawValue && typeof rawValue === 'object' && Array.isArray(rawValue.stops)) {
    const spec = buildGradientSpec({
      angleDeg: rawValue.angleDeg !== undefined ? rawValue.angleDeg : 180,
      box: [nodeBox[2], nodeBox[3]],
      stops: rawValue.stops,
    });
    return paramRows.internGradient(spec);
  }
  throw new TypeError('paramRow state value must be a non-negative integer row or a gradient spec {angleDeg, stops}');
}

class ParamRowCollector {
  constructor() {
    this.rows = [];
    this.keys = new Map();
  }

  internGradient(spec) {
    const key = JSON.stringify(spec);
    const existing = this.keys.get(key);
    if (existing !== undefined) return existing;
    const rowIndex = this.rows.length;
    this.rows.push(encodeGradientRow(spec));
    this.keys.set(key, rowIndex);
    return rowIndex;
  }
}

export function normalizeBundle(input) {
  let raw = input;
  if (isAir1Source(input)) return normalizeAir1Bundle(input, {});
  if (typeof raw === 'string') {
    throw new Error(`mountIR: string template id '${raw}' must be resolved via preset lookup before mountIR`);
  }
  if (!raw || typeof raw !== 'object') throw new TypeError('mountIR: templateSpecOrAir1 must be an object or AIR1 bytes');
  if (raw.templates && !Array.isArray(raw.templates) && Array.isArray(raw.order) && raw.templates[raw.order[0]] && raw.templates[raw.order[0]].runtimeTemplate) {
    return raw; // already normalized bundle — idempotent
  }
  if (raw.templateSpec) raw = raw.templateSpec;

  let list = [];
  if (Array.isArray(raw.templates)) list = raw.templates;
  else if (raw.templates && typeof raw.templates === 'object') {
    list = Object.keys(raw.templates).map((k) => ({ name: k, ...raw.templates[k] }));
  } else if (Array.isArray(raw.nodes)) {
    list = [raw];
  } else {
    throw new Error('templateSpec requires templates[] / templates{} map or a single template { nodes: [...] }');
  }
  if (list.length === 0) throw new Error('templateSpec contains zero templates');

  const paramRows = new ParamRowCollector();
  const templates = {};
  const order = [];

  for (let ti = 0; ti < list.length; ti += 1) {
    const rt = list[ti];
    if (!rt || typeof rt !== 'object') throw new Error(`templates[${ti}] must be object`);
    const name = rt.name || rt.templateId || `template-${ti}`;
    if (templates[name]) throw new Error(`duplicate template name '${name}' in bundle`);
    const templateId = rt.templateId || `mountir.${name}`;
    const componentShapeKey = rt.componentShapeKey || `shape.${name}`;
    if (!Array.isArray(rt.nodes) || rt.nodes.length === 0) {
      throw new Error(`template '${name}' requires non-empty nodes array`);
    }
    const nodes = rt.nodes.map((n, i) => normalizeNode(n, i, name, paramRows));
    const nodeById = new Map();
    for (const n of nodes) {
      if (nodeById.has(n.id)) throw new Error(`template '${name}' duplicate node id '${n.id}'`);
      nodeById.set(n.id, n);
    }

    const slots = [];
    const slotNameSet = new Set();
    for (let ni = 0; ni < nodes.length; ni += 1) {
      const n = nodes[ni];
      const nSlots = n.slots;
      for (let si = 0; si < nSlots.length; si += 1) {
        const s = nSlots[si];
        s.nodeId = n.id;
        s.nodeIndex = n.index;
        if (slotNameSet.has(s.name)) throw new Error(`template '${name}' duplicate slot name '${s.name}'`);
        slotNameSet.add(s.name);
        slots.push(s);
      }
    }

    const fields = [];
    const stateDescriptors = [];
    for (const s of slots) {
      if (s.type === 'text') {
        fields.push({ name: s.widthFieldName, type: 'f32', default: s.fixedWidth });
      } else if (s.type === 'progress') {
        fields.push({ name: s.progressFieldName, type: 'f32', default: s.initialValue });
      } else if (s.type === 'state') {
        fields.push({ name: s.stateFieldName, type: 'u32', default: s.initialValue });
        s.targets.forEach((t, ti) => {
          const targetNode = nodeById.get(t.nodeId);
          if (!targetNode) throw new Error(`state slot '${s.name}' target references unknown node '${t.nodeId}'`);
          if (t.kind === 'color') {
            t.states = t.states.map((c) => assertColor(c, `slot ${s.name} color state`));
            const base = `${s.name}__t${ti}_`;
            const names = [base + 'r', base + 'g', base + 'b', base + 'a'];
            const init = t.states[s.initialValue];
            for (let ci = 0; ci < 4; ci += 1) {
              fields.push({ name: names[ci], type: 'f32', default: init[ci] });
            }
            t.fields = names;
          } else {
            t.states = t.states.map((v) => {
              if (t.kind === 'paramRow') return resolveParamRowValue(v, paramRows, targetNode.box);
              return finite(v, `slot ${s.name} state value`);
            });
            const fn = `${s.name}__t${ti}_v`;
            fields.push({ name: fn, type: 'f32', default: t.states[s.initialValue] });
            t.fields = [fn];
          }
        });
        stateDescriptors.push(s);
      }
    }

    const baseSlotsDescriptor = slots.map((s) => {
      if (s.type === 'text') {
        return {
          name: s.name,
          type: 'text',
          fieldName: s.widthFieldName,
          intrinsicWidthIsolation: true,
        };
      }
      if (s.type === 'progress') {
        return { name: s.name, type: 'progress', fieldName: s.progressFieldName };
      }
      if (s.type === 'visibility') {
        return { name: s.name, type: 'visibility' };
      }
      return { name: s.name, type: 'state', fieldName: s.stateFieldName };
    });

    if (stateDescriptors.length > 0) {
      // Layout-only pass1: state patch entries only consume field blockOffsets.
      const pass1 = computeFieldLayout(fields, templateId);
      for (let i = 0; i < slots.length; i += 1) {
        const s = slots[i];
        if (s.type !== 'state') continue;
        const patchesPerState = [];
        for (let sid = 0; sid < s.stateCount; sid += 1) {
          const entries = [];
          s.targets.forEach((t) => {
            if (t.kind === 'color') {
              for (let c = 0; c < 4; c += 1) {
                const field = pass1.fieldMap.get(t.fields[c]);
                entries.push([field.blockOffset, 'f32', t.states[sid][c]]);
              }
            } else {
              const field = pass1.fieldMap.get(t.fields[0]);
              entries.push([field.blockOffset, 'f32', t.states[sid]]);
            }
          });
          patchesPerState.push(entries);
        }
        baseSlotsDescriptor[i] = {
          name: s.name,
          type: 'state',
          fieldName: s.stateFieldName,
          statePatch: { stateCount: s.stateCount, patchesPerState },
        };
      }
    }

    const descriptor = {
      templateId,
      componentShapeKey,
      skeletonElementCount: nodes.length,
      fields,
      slots: baseSlotsDescriptor,
    };
    const normalizedRuntimeTemplate = normalizeTemplateDescriptor(descriptor);

    const groups = [];
    const groupSet = new Set();
    for (const n of nodes) {
      if (!groupSet.has(n.group)) {
        groupSet.add(n.group);
        groups.push(n.group);
      }
    }

    templates[name] = {
      name,
      templateId,
      componentShapeKey,
      group: rt.group || nodes[0].group || 'root',
      scissorId: rt.scissorId !== undefined ? rt.scissorId : (nodes[0].scissorId || 0),
      scissorRect: rt.scissorRect || null,
      nodes,
      slots,
      slotMap: new Map(slots.map((s) => [s.name, s])),
      groups,
      descriptor,
      runtimeTemplate: normalizedRuntimeTemplate,
      paramRows: paramRows.rows,
    };
    order.push(name);
  }

  return {
    format: TEMPLATE_SPEC_FORMAT,
    bundleId: (raw && raw.bundleId) || 'mountir-bundle',
    templates,
    order,
    paramRows,
    __rawSpec: raw && typeof raw === 'object' ? raw : null,
  };
}

export function collectBundleParamRows(bundle) {
  return bundle.paramRows.rows.slice();
}

export function estimateInstancesForTemplate(compiled) {
  let vectorInstances = 0;
  let glyphInstances = 0;
  let prototypeTextBlocks = 0;
  for (const n of compiled.nodes) {
    if (n.kind === 'progress') vectorInstances += 2;
    else if (n.kind === 'text') {
      if (n.prototypeTextBlock) {
        vectorInstances += 1;
        prototypeTextBlocks += 1;
      } else glyphInstances += n.maxChars;
    } else vectorInstances += 1;
  }
  return {
    logicalNodes: compiled.nodes.length,
    vectorInstances,
    glyphInstances,
    prototypeTextBlocks,
    totalVecInstances: vectorInstances + glyphInstances,
  };
}

export { V_OFFSETS, V_FLOATS, WHITE };
