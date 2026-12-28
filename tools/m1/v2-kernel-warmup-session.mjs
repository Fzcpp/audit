// ABI v2 kernel prewarm session for the M1 boot-prewarm hook (pure Node,
// zero-template synthetic probe node). The old v1 audit_* session layer was
// removed with the Phase C hard cut; this adapter drives the shipped
// air_layout_* v2 exports directly so engine-level compile warmup stays
// possible without importing any legacy kernel code.

export const V2_KERNEL_WARMUP_PROBE_NODE_COUNT = 1;
export const V2_KERNEL_WARMUP_PROBE_BOX_COUNT = 1;

const V2_ABI_VERSION = 2;
const V2_ABI_HEADER_BYTES = 48;
const V2_ABI_STYLE_BYTES = 512;
const V2_ABI_INPUT_BYTES = V2_ABI_HEADER_BYTES + 32 + V2_ABI_STYLE_BYTES;
const V2_ABI_HEADER_FLAG_FULL = 1;
const V2_ABI_FONT_ASSET_NONE = 0xffffffff;
const V2_ABI_NONE_TEXT_RUN = 0xffffffff;
const V2_ABI_DISPLAY_WORD = 1;
const V2_ABI_DISPLAY_BLOCK = 2;
const V2_ABI_WIDTH_UNIT_WORD = 7;
const V2_ABI_WIDTH_VALUE_WORD = 8;
const V2_ABI_HEIGHT_UNIT_WORD = 9;
const V2_ABI_HEIGHT_VALUE_WORD = 10;
const V2_ABI_UNIT_PX = 1;
const V2_REQUIRED_EXPORTS = Object.freeze([
  'air_layout_abi_version',
  'air_layout_session_new',
  'air_layout_session_free',
  'air_layout_input_ensure_capacity',
  'air_layout_set_tree',
  'air_layout_relayout',
  'air_layout_output_count',
]);

function validateV2LayoutExports(exportsObj) {
  if (!exportsObj || typeof exportsObj !== 'object') {
    throw new Error('layout kernel wasm exports object is required');
  }
  for (const name of V2_REQUIRED_EXPORTS) {
    if (typeof exportsObj[name] !== 'function') {
      throw new Error(`layout kernel v2 wasm export ${name} is missing or not a function`);
    }
  }
  if (!exportsObj.memory || !exportsObj.memory.buffer || typeof exportsObj.memory.buffer.byteLength !== 'number') {
    throw new Error('layout kernel wasm exports.memory must expose an ArrayBuffer buffer');
  }
  return exportsObj;
}

export function createV2KernelWarmupSession(exportsObj) {
  const api = validateV2LayoutExports(exportsObj);
  const trees = new Map();
  const stats = { fullCount: 0, deltaCount: 0, resyncCount: 0, sessionFreeCount: 0 };
  const freeHandle = (handle) => {
    try {
      api.air_layout_session_free(handle);
    } catch {
      /* free failure still releases the JS tree record */
    }
    stats.sessionFreeCount += 1;
  };
  return {
    mountTree(treeKey, descriptor) {
      if (trees.has(treeKey)) throw new Error(`tree ${treeKey} is already mounted`);
      const viewport = descriptor && descriptor.viewport ? descriptor.viewport : null;
      if (!viewport || !(viewport.width > 0) || !(viewport.height > 0) || !(viewport.dpr > 0)) {
        throw new Error('mountTree requires a positive viewport');
      }
      if ((api.air_layout_abi_version() >>> 0) !== V2_ABI_VERSION) {
        throw new Error(`air_layout_abi_version() must be ${V2_ABI_VERSION}`);
      }
      const handle = api.air_layout_session_new() >>> 0;
      if (handle === 0) throw new Error('air_layout_session_new() returned 0');
      let mounted = false;
      try {
        const base = api.air_layout_input_ensure_capacity(V2_ABI_INPUT_BYTES) >>> 0;
        if (base === 0) throw new Error('air_layout_input_ensure_capacity() returned null');
        const dv = new DataView(api.memory.buffer);
        const header = base;
        dv.setUint32(header + 0, V2_ABI_VERSION, true);
        dv.setUint32(header + 4, V2_ABI_HEADER_FLAG_FULL, true);
        dv.setFloat32(header + 8, viewport.width, true);
        dv.setFloat32(header + 12, viewport.height, true);
        dv.setFloat32(header + 16, 16, true);
        dv.setUint32(header + 20, V2_KERNEL_WARMUP_PROBE_NODE_COUNT, true);
        dv.setUint32(header + 24, 1, true);
        dv.setUint32(header + 28, 0, true);
        dv.setUint32(header + 32, V2_ABI_FONT_ASSET_NONE, true);
        dv.setFloat32(header + 36, 0, true);
        dv.setFloat32(header + 40, 0, true);
        dv.setFloat32(header + 44, viewport.dpr, true);
        const parent = base + 48;
        dv.setInt32(parent, -1, true);
        const styleId = base + 52;
        dv.setUint32(styleId, 0, true);
        const flags = base + 56;
        dv.setUint32(flags, 0, true);
        const textRunId = base + 60;
        dv.setUint32(textRunId, V2_ABI_NONE_TEXT_RUN, true);
        const intrinsicW = base + 64;
        dv.setFloat32(intrinsicW, 0, true);
        const intrinsicH = base + 68;
        dv.setFloat32(intrinsicH, 0, true);
        const colSpan = base + 72;
        dv.setUint16(colSpan, 1, true);
        const rowSpan = base + 74;
        dv.setUint16(rowSpan, 1, true);
        const externalId = base + 76;
        dv.setUint32(externalId, 1, true);
        const styleTable = base + 80;
        new Uint8Array(api.memory.buffer, styleTable, V2_ABI_STYLE_BYTES).fill(0);
        dv.setUint32(styleTable + V2_ABI_DISPLAY_WORD * 4, V2_ABI_DISPLAY_BLOCK, true);
        dv.setUint32(styleTable + V2_ABI_WIDTH_UNIT_WORD * 4, V2_ABI_UNIT_PX, true);
        dv.setFloat32(styleTable + V2_ABI_WIDTH_VALUE_WORD * 4, 1, true);
        dv.setUint32(styleTable + V2_ABI_HEIGHT_UNIT_WORD * 4, V2_ABI_UNIT_PX, true);
        dv.setFloat32(styleTable + V2_ABI_HEIGHT_VALUE_WORD * 4, 1, true);
        const setStatus = api.air_layout_set_tree(
          handle,
          header,
          parent,
          styleId,
          flags,
          textRunId,
          intrinsicW,
          intrinsicH,
          colSpan,
          rowSpan,
          externalId,
          styleTable,
        ) >>> 0;
        if (setStatus !== 0) throw new Error(`air_layout_set_tree failed with status ${setStatus}`);
        const relayoutStatus = api.air_layout_relayout(handle, header, 0, 0) >>> 0;
        if (relayoutStatus !== 0) throw new Error(`air_layout_relayout failed with status ${relayoutStatus}`);
        const boxCount = api.air_layout_output_count(handle) >>> 0;
        if (boxCount !== V2_KERNEL_WARMUP_PROBE_BOX_COUNT) {
          throw new Error(`air_layout_output_count returned ${boxCount} (expected ${V2_KERNEL_WARMUP_PROBE_BOX_COUNT})`);
        }
        trees.set(treeKey, { handle, boxCount, styleCount: 1 });
        stats.fullCount += 1;
        mounted = true;
        return { status: 0, boxCount, needsFull: false, probeNodeCount: V2_KERNEL_WARMUP_PROBE_NODE_COUNT };
      } finally {
        if (!mounted) freeHandle(handle);
      }
    },
    sessionInfo(treeKey) {
      const entry = trees.get(treeKey);
      if (!entry) return null;
      return {
        treeKey,
        live: true,
        nodeCount: 0,
        probeNodeCount: V2_KERNEL_WARMUP_PROBE_NODE_COUNT,
        internedStyleCount: entry.styleCount,
        abiVersion: V2_ABI_VERSION,
      };
    },
    dispose(treeKey) {
      const entry = trees.get(treeKey);
      if (!entry) return false;
      trees.delete(treeKey);
      freeHandle(entry.handle);
      return true;
    },
    disposeAll() {
      for (const key of [...trees.keys()]) this.dispose(key);
    },
    get stats() {
      return { ...stats };
    },
  };
}
