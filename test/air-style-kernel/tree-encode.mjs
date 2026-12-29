/**
 * AST1 tree snapshot encoder (JS side) mirroring
 * `crates/audit-style-kernel/src/tree.rs`.
 */

export const TREE_MAGIC = 'AST1';
export const TREE_VERSION = 1;
export const KIND_PSEUDO = 4;

const PSEUDO_BITS = Object.freeze({
  hover: 1 << 0,
  active: 1 << 1,
  focus: 1 << 2,
  'focus-visible': 1 << 3,
  'focus-within': 1 << 4,
  disabled: 1 << 5,
  checked: 1 << 6,
  enabled: 1 << 7,
});

class Writer {
  constructor() {
    this.out = [];
  }
  u8(v) {
    this.out.push(v & 0xff);
  }
  u32(v) {
    this.out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  }
  i32(v) {
    this.u32(v >>> 0);
  }
  f64(v) {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setFloat64(0, v, true);
    const bytes = new Uint8Array(buf);
    for (const b of bytes) this.out.push(b);
  }
  ascii(s) {
    for (let i = 0; i < s.length; i += 1) this.out.push(s.charCodeAt(i) & 0xff);
  }
  string(s) {
    const units = [];
    for (let i = 0; i < s.length; i += 1) units.push(s.charCodeAt(i));
    this.u32(units.length);
    for (const u of units) {
      this.out.push(u & 0xff, (u >>> 8) & 0xff);
    }
  }
  toUint8Array() {
    return Uint8Array.from(this.out);
  }
}

function collectNodes(root) {
  const nodes = [];
  const visit = (node, parentIndex) => {
    const index = nodes.length;
    nodes.push({ node, parentIndex });
    for (const child of node.childNodes || []) visit(child, index);
  };
  visit(root, -1);
  return nodes;
}

function pseudoBitsOf(node) {
  const states = node.__pseudoStates;
  if (!states) return 0;
  let bits = 0;
  for (const s of states) {
    const bit = PSEUDO_BITS[String(s).toLowerCase()];
    if (bit) bits |= bit;
  }
  return bits;
}

function isElement(node) {
  return typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#';
}

export const TREE_FLAG_UA_DEFAULTS = 1 << 0;
export const TREE_FLAG_SCHEMA_REV1 = 1 << 1;
// M236: header flag bit2 appends four f64 safe-area insets (top, right,
// bottom, left) after the flags word so the Rust cascade can resolve
// env(safe-area-inset-*). Clear keeps the pre-M236 AST1 byte layout and
// defaults every inset to 0 (desktop default). Mirrors
// `TREE_FLAG_SAFE_AREA_INSETS` in crates/audit-style-kernel/src/tree.rs.
export const TREE_FLAG_SAFE_AREA_INSETS = 1 << 2;

function collectPseudoNodes(entries) {
  const out = [];
  for (let i = 0; i < entries.length; i += 1) {
    const { node } = entries[i];
    if (!isElement(node)) continue;
    const pseudos = node.__pseudoElements;
    if (!Array.isArray(pseudos)) continue;
    for (const pseudo of pseudos) {
      if (typeof pseudo !== 'string' || pseudo.trim() === '') {
        throw new RangeError('encodeTree: __pseudoElements entries must be non-empty strings');
      }
      out.push({ node, originIndex: i, pseudo });
    }
  }
  return out;
}

/** Pseudo nodes appended by `encodeTree`, in encoded order (after all normal nodes). */
export function pseudoNodeIndices(root) {
  const entries = collectNodes(root);
  const pseudos = collectPseudoNodes(entries);
  return pseudos.map((p, i) => ({
    node: p.node,
    originIndex: p.originIndex,
    pseudo: p.pseudo,
    index: entries.length + i,
  }));
}

/** Number of AST1 nodes (normal + pseudo) encoded for `root`. */
export function treeNodeCount(root) {
  const entries = collectNodes(root);
  return entries.length + collectPseudoNodes(entries).length;
}

/**
 * Encode a resolver virtual tree (`doc()` / `el()` / `textNode()` from
 * test/air-style/helpers.mjs) into AST1 bytes. Element nodes carrying a
 * `__pseudoElements` string array get trailing `KIND_PSEUDO` nodes (parent =
 * origin element index, normalized pseudo name string) appended after all
 * normal nodes.
 * @param {object} root
 * @param {{viewport?:{width:number,height:number}, defaultFontSize?:number, uaDefaults?:boolean, schemaRev?:0|1, safeAreaInsets?:{top?:number,right?:number,bottom?:number,left?:number}|number[]}} options
 *   `schemaRev: 1` sets `TREE_FLAG_SCHEMA_REV1` so the style kernel emits
 *   StyleRecord v2 rev1 words 120-125; default (0 / omitted) keeps rev0.
 *   `safeAreaInsets` (M236) sets `TREE_FLAG_SAFE_AREA_INSETS` and writes four
 *   f64 insets (top, right, bottom, left) after the header flags; omitted
 *   keeps the pre-M236 layout with zero insets.
 * @returns {Uint8Array}
 */
export function encodeTree(root, options) {
  const vp = options.viewport || { width: 0, height: 0 };
  const defaultFontSize = options.defaultFontSize === undefined ? 16 : options.defaultFontSize;
  const schemaRev = options.schemaRev === undefined ? 0 : options.schemaRev;
  if (schemaRev !== 0 && schemaRev !== 1) {
    throw new RangeError(`encodeTree: schemaRev must be 0 or 1, got ${String(options.schemaRev)}`);
  }
  let safeArea = null;
  if (options.safeAreaInsets !== undefined && options.safeAreaInsets !== null) {
    const raw = options.safeAreaInsets;
    const read = (key, index) => {
      const v = Array.isArray(raw) ? raw[index] : raw[key];
      if (v === undefined) return 0;
      const n = Number(v);
      if (!Number.isFinite(n)) throw new RangeError(`encodeTree: safeAreaInsets.${key} must be finite`);
      return n > 0 ? n : 0;
    };
    safeArea = [read('top', 0), read('right', 1), read('bottom', 2), read('left', 3)];
  }
  const flags = (options.uaDefaults === false ? 0 : TREE_FLAG_UA_DEFAULTS)
    | (schemaRev === 1 ? TREE_FLAG_SCHEMA_REV1 : 0)
    | (safeArea !== null ? TREE_FLAG_SAFE_AREA_INSETS : 0);
  const entries = collectNodes(root);
  const pseudos = collectPseudoNodes(entries);
  const w = new Writer();
  w.ascii(TREE_MAGIC);
  w.u32(TREE_VERSION);
  w.u32(entries.length + pseudos.length);
  w.f64(vp.width || 0);
  w.f64(vp.height || 0);
  w.f64(defaultFontSize);
  w.u32(flags);
  if (safeArea !== null) {
    for (const v of safeArea) w.f64(v);
  }
  for (const { node, parentIndex } of entries) {
    w.i32(parentIndex);
    let kind = 0;
    if (node.tagName === '#DOCUMENT') kind = 2;
    else if (node.tagName === '#TEXT' || node.tagName === '#CDATA_SECTION_NODE') kind = 1;
    else if (node.tagName === '#COMMENT') kind = 3;
    w.u8(kind);
    let nodeFlags = 0;
    if (isElement(node)) {
      if (node.disabled === true) nodeFlags |= 1;
      if (node.checked === true) nodeFlags |= 2;
    }
    const text = typeof node.textContent === 'string' ? node.textContent : '';
    const hasChildren = Array.isArray(node.childNodes) && node.childNodes.length > 0;
    if (kind === 1) {
      if (text.length > 0) nodeFlags |= 4;
    } else if (!hasChildren && text.length > 0) {
      nodeFlags |= 4;
    }
    w.u32(nodeFlags);
    w.u32(pseudoBitsOf(node));
    w.string(typeof node.tagName === 'string' ? node.tagName : '');
    w.string(typeof node.id === 'string' ? node.id : '');
    w.string(typeof node.className === 'string' ? node.className : '');
    const attrs = node.attributes && typeof node.attributes === 'object' ? node.attributes : {};
    const attrEntries = Object.entries(attrs);
    w.u32(attrEntries.length);
    for (const [k, v] of attrEntries) {
      w.string(String(k));
      w.string(v === true ? '' : String(v));
    }
    const inline = [];
    const style = node.style;
    if (typeof style === 'string') {
      throw new Error('encodeTree: string style not supported in this PoC adapter');
    }
    if (style && typeof style === 'object') {
      for (const key of Object.keys(style)) {
        if (key === 'cssText' || key === 'length') continue;
        const val = style[key];
        if (val === null || val === undefined || typeof val === 'function') continue;
        if (typeof val === 'object') {
          if (val.value !== undefined && val.value !== null) {
            inline.push([key, String(val.value), val.important === true]);
          }
          continue;
        }
        inline.push([key, String(val), false]);
      }
    }
    w.u32(inline.length);
    for (const [prop, value, important] of inline) {
      w.string(prop);
      w.string(value);
      w.u8(important ? 1 : 0);
    }
  }
  for (const { originIndex, pseudo } of pseudos) {
    w.i32(originIndex);
    w.u8(KIND_PSEUDO);
    w.u32(0); // flags
    w.u32(0); // pseudo_state_bits
    w.string('');
    w.string('');
    w.string('');
    w.u32(0); // attributes
    w.u32(0); // inline declarations
    w.string(pseudo);
  }
  return w.toUint8Array();
}

export function collectElementNodes(root) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (isElement(node)) out.push(node);
    for (const child of node.childNodes || []) walk(child);
  };
  walk(root);
  return out;
}

/** Map each element node to its AST1 node index (pre-order over all nodes). */
export function elementNodeIndices(root) {
  const out = [];
  let index = 0;
  const walk = (node) => {
    const current = index;
    index += 1;
    if (isElement(node)) out.push({ node, index: current });
    for (const child of node.childNodes || []) walk(child);
  };
  walk(root);
  return out;
}
