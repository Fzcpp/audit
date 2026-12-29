#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const CORE_FUNCTION_EXPORTS = Object.freeze([
  'air_core_abi_version',
  'air_core_capabilities',
]);
export const LAYOUT_FUNCTION_EXPORTS = Object.freeze([
  'air_layout_abi_version',
  'air_layout_apply_delta',
  'air_layout_clip_count',
  'air_layout_clip_ptr',
  'air_layout_input_capacity',
  'air_layout_input_ensure_capacity',
  'air_layout_input_ptr',
  'air_layout_lines_count',
  'air_layout_lines_ptr',
  'air_layout_lines_stride',
  'air_layout_output_count',
  'air_layout_output_ptr',
  'air_layout_output_stride',
  'air_layout_pseudo_count',
  'air_layout_pseudo_ptr',
  'air_layout_register_font_asset',
  'air_layout_relayout',
  'air_layout_relayout_viewport',
  'air_layout_session_free',
  'air_layout_session_new',
  'air_layout_set_clip_shapes',
  'air_layout_set_pseudo_specs',
  'air_layout_set_side_tables',
  'air_layout_set_tree',
  'air_layout_set_tree_flat_styles',
  'air_layout_stage_text_run',
  'air_layout_sticky_count',
  'air_layout_sticky_ptr',
  'air_layout_touched_count',
  'air_layout_touched_ptr',
  'air_layout_touched_range_count',
  'air_layout_touched_range_stride',
  'air_layout_touched_ranges_ptr',
  'air_layout_touched_stride',
]);
export const STYLE_FUNCTION_EXPORTS = Object.freeze([
  'air_style_abi_version',
  'air_style_errors_ptr',
  'air_style_input_ensure',
  'air_style_input_ptr',
  'air_style_node_count',
  'air_style_recomputed_count',
  'air_style_register_rules',
  'air_style_resolve',
  'air_style_session_free',
  'air_style_session_new',
  'air_style_set_tree',
  'air_style_side_bytes_len',
  'air_style_side_bytes_ptr',
  'air_style_side_row_count',
  'air_style_styles_ptr',
]);
export const RENDER_FUNCTION_EXPORTS = Object.freeze([
  'air_render_abi_version',
  'air_render_batch_count',
  'air_render_batch_stride_u32',
  'air_render_batches_ptr',
  'air_render_build',
  'air_render_glyph_stride_u32',
  'air_render_grad_table_len',
  'air_render_grad_table_present',
  'air_render_grad_table_ptr',
  'air_render_grad_table_stop_count',
  'air_render_grad_table_used_texels',
  'air_render_grad_table_version',
  'air_render_grad_table_width',
  'air_render_gradient_stop_stride_u32',
  'air_render_gradient_stride_u32',
  'air_render_input_capacity_u32',
  'air_render_input_ensure_capacity',
  'air_render_instance_count',
  'air_render_instance_stride_floats',
  'air_render_instances_ptr',
  'air_render_item_count',
  'air_render_item_matrices_ptr',
  'air_render_item_matrix_stride_floats',
  'air_render_item_stride_floats',
  'air_render_items_ptr',
  'air_render_last_status',
  'air_render_node_stride_u32',
  'air_render_plan_version',
  'air_render_protocol_error_len',
  'air_render_protocol_error_ptr',
  'air_render_run_stride_u32',
  'air_render_session_free',
  'air_render_session_new',
  'air_render_set_gradients',
  'air_render_set_styles',
  'air_render_set_text',
  'air_render_set_transforms',
  'air_render_set_tree',
  'air_render_set_viewport',
  'air_render_style_stride_u32',
  'air_render_transform_stride_u32',
  'air_render_unsupported_feature',
  'air_render_unsupported_node',
]);
export const FONT_FUNCTION_EXPORTS = Object.freeze([
  'fs_advance_of',
  'fs_ascender_px',
  'fs_check_shaping',
  'fs_descender_px',
  'fs_fill_advances',
  'fs_font_hash',
  'fs_glyph_bbox',
  'fs_input_capacity',
  'fs_input_ensure_capacity',
  'fs_input_ptr',
  'fs_kern_of',
  'fs_line_height_px',
  'fs_output_ptr',
  'fs_parse_face',
  'fs_units_per_em',
]);
export const EXPECTED_FUNCTION_EXPORTS = Object.freeze([
  ...CORE_FUNCTION_EXPORTS,
  ...LAYOUT_FUNCTION_EXPORTS,
  ...STYLE_FUNCTION_EXPORTS,
  ...RENDER_FUNCTION_EXPORTS,
  ...FONT_FUNCTION_EXPORTS,
]);
export const REQUIRED_LINKER_EXPORTS = Object.freeze(['memory', '__data_end', '__heap_base']);
export const EXPECTED_ABI_VERSION = 1;
// Canonical capability mapping (M102/M110/M113/M114/M99 majority):
// bit0 RESERVED (must be 0), bit1 LAYOUT=0x02, bit2 STYLE=0x04,
// bit3 RENDER_PLAN=0x08, bit4 FONT=0x10, bit5 SHARED_MEMORY=0x20,
// bit6 ZERO_COPY_ARENA=0x40; KNOWN_MASK = 0x7e (bits 1..6).
export const CAP_RESERVED_BIT0 = 0x01;
export const CAP_LAYOUT = 0x02;
export const CAP_STYLE = 0x04;
export const CAP_RENDER_PLAN = 0x08;
export const CAP_FONT = 0x10;
export const CAP_SHARED_MEMORY = 0x20;
export const CAP_ZERO_COPY_ARENA = 0x40;
export const KNOWN_CAPABILITIES = 0x7e;
export const EXPECTED_CAPABILITIES = KNOWN_CAPABILITIES;

const EXPORT_KINDS = ['function', 'table', 'memory', 'global', 'tag'];

function fail(message) {
  throw new Error(message);
}

function readU32Leb(bytes, cursor) {
  let result = 0;
  let shift = 0;
  for (let i = 0; i < 5; i++) {
    if (cursor.offset >= bytes.length) fail('truncated u32 leb128');
    const byte = bytes[cursor.offset++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return result >>> 0;
    shift += 7;
  }
  fail('u32 leb128 exceeds 5 bytes');
}

function readName(bytes, cursor) {
  const length = readU32Leb(bytes, cursor);
  if (cursor.offset + length > bytes.length) fail('truncated name');
  const value = Buffer.from(
    bytes.buffer,
    bytes.byteOffset + cursor.offset,
    length,
  ).toString('utf8');
  cursor.offset += length;
  return value;
}

function skipLimits(bytes, cursor) {
  const flags = readU32Leb(bytes, cursor);
  if (flags > 7) fail(`unsupported limits flags ${flags}`);
  if ((flags & 4) !== 0) {
    readU32Leb(bytes, cursor);
    readU32Leb(bytes, cursor);
    if ((flags & 1) !== 0) {
      readU32Leb(bytes, cursor);
      readU32Leb(bytes, cursor);
    }
  } else {
    readU32Leb(bytes, cursor);
    if ((flags & 1) !== 0) readU32Leb(bytes, cursor);
  }
}

export function parseWasmModule(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 8) fail('truncated wasm header');
  for (const [index, expected] of [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00].entries()) {
    if (bytes[index] !== expected) fail(`bad wasm header byte at ${index}`);
  }
  const cursor = { offset: 8 };
  const imports = [];
  const exports = [];
  const sections = [];
  while (cursor.offset < bytes.length) {
    const id = bytes[cursor.offset++];
    const size = readU32Leb(bytes, cursor);
    const end = cursor.offset + size;
    if (end > bytes.length) fail(`section ${id} overruns module`);
    sections.push(id);
    if (id === 2) {
      const count = readU32Leb(bytes, cursor);
      for (let i = 0; i < count; i++) {
        const module = readName(bytes, cursor);
        const field = readName(bytes, cursor);
        if (cursor.offset >= bytes.length) fail('truncated import kind');
        const kind = bytes[cursor.offset++];
        if (kind === 0) {
          readU32Leb(bytes, cursor);
        } else if (kind === 1) {
          cursor.offset += 1;
          skipLimits(bytes, cursor);
        } else if (kind === 2) {
          skipLimits(bytes, cursor);
        } else if (kind === 3) {
          cursor.offset += 2;
        } else if (kind === 4) {
          cursor.offset += 1;
          readU32Leb(bytes, cursor);
        } else {
          fail(`unknown import kind ${kind}`);
        }
        imports.push({ module, field, kind });
      }
    } else if (id === 7) {
      const count = readU32Leb(bytes, cursor);
      for (let i = 0; i < count; i++) {
        const name = readName(bytes, cursor);
        if (cursor.offset >= bytes.length) fail('truncated export kind');
        const kind = bytes[cursor.offset++];
        const index = readU32Leb(bytes, cursor);
        exports.push({
          name,
          kind,
          kindName: EXPORT_KINDS[kind] ?? `unknown(${kind})`,
          index,
        });
      }
    }
    cursor.offset = end;
  }
  return { bytes, imports, exports, sections };
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function verifyCoreWasm(input, options = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const parsed = parseWasmModule(bytes);
  if (parsed.imports.length !== 0) {
    fail(`expected 0 imports, got ${parsed.imports.length}`);
  }
  const exportNames = parsed.exports.map((entry) => entry.name);
  if (new Set(exportNames).size !== exportNames.length) fail('duplicate export names');
  const memories = parsed.exports.filter((entry) => entry.kind === 2);
  if (memories.length !== 1 || memories[0].name !== 'memory') {
    fail(
      `expected exactly one memory export named "memory", got ${memories.map((m) => m.name).join(', ') || 'none'}`,
    );
  }
  const globals = parsed.exports.filter((entry) => entry.kind === 3).map((entry) => entry.name);
  for (const required of ['__data_end', '__heap_base']) {
    if (!globals.includes(required)) fail(`missing linker global export ${required}`);
  }
  const expectedFunctions = [...(options.expectedFunctions ?? EXPECTED_FUNCTION_EXPORTS)].sort();
  const actualFunctions = parsed.exports
    .filter((entry) => entry.kind === 0)
    .map((entry) => entry.name)
    .sort();
  if (JSON.stringify(actualFunctions) !== JSON.stringify(expectedFunctions)) {
    const expectedSet = new Set(expectedFunctions);
    const actualSet = new Set(actualFunctions);
    const missing = expectedFunctions.filter((name) => !actualSet.has(name));
    const extra = actualFunctions.filter((name) => !expectedSet.has(name));
    fail(
      `function export mismatch: expected ${expectedFunctions.length}, got ${actualFunctions.length}` +
        (missing.length ? `; missing [${missing.join(', ')}]` : '') +
        (extra.length ? `; extra [${extra.join(', ')}]` : ''),
    );
  }
  const expectedKinds = new Map();
  for (const name of expectedFunctions) expectedKinds.set(name, 'function');
  expectedKinds.set('memory', 'memory');
  expectedKinds.set('__data_end', 'global');
  expectedKinds.set('__heap_base', 'global');
  const actualKinds = new Map(parsed.exports.map((entry) => [entry.name, entry.kindName]));
  const extraExports = [...actualKinds.keys()].filter((name) => !expectedKinds.has(name)).sort();
  if (extraExports.length > 0) {
    fail(`unexpected extra exports: [${extraExports.join(', ')}]`);
  }
  const kindMismatches = [];
  for (const [name, kindName] of expectedKinds) {
    const actualKind = actualKinds.get(name);
    if (actualKind !== kindName) kindMismatches.push(`${name} expected ${kindName}, got ${actualKind ?? 'missing'}`);
  }
  if (kindMismatches.length > 0) {
    fail(`export kind mismatch: ${kindMismatches.join('; ')}`);
  }
  let instance;
  try {
    instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  } catch (error) {
    fail(`instantiation failed: ${error.message}`);
  }
  const exports = instance.exports;
  const abiVersion = exports.air_core_abi_version();
  if (abiVersion !== EXPECTED_ABI_VERSION) {
    fail(`air_core_abi_version()=${abiVersion}, expected ${EXPECTED_ABI_VERSION}`);
  }
  const capabilities = exports.air_core_capabilities();
  const expectedCapabilities = options.expectedCapabilities ?? EXPECTED_CAPABILITIES;
  if (capabilities !== expectedCapabilities) {
    fail(
      `air_core_capabilities()=${capabilities}, expected ${expectedCapabilities}`,
    );
  }
  if ((capabilities & CAP_RESERVED_BIT0) !== 0) {
    fail(`air_core_capabilities()=${capabilities} sets reserved bit 0`);
  }
  if ((capabilities & ~KNOWN_CAPABILITIES) !== 0) {
    fail(
      `air_core_capabilities()=${capabilities} sets bits outside KNOWN_CAPABILITIES (0x${KNOWN_CAPABILITIES.toString(16)})`,
    );
  }
  return {
    size: bytes.length,
    sha256: sha256Hex(bytes),
    imports: parsed.imports.length,
    memories: memories.length,
    globals,
    functions: actualFunctions,
    exportCount: parsed.exports.length,
    exports: parsed.exports.map((entry) => `${entry.name}:${entry.kindName}`),
    abiVersion,
    capabilities,
  };
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIST = path.resolve(HERE, '..', 'dist', 'audit_core.wasm');

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const target = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_DIST;
    const summary = verifyCoreWasm(readFileSync(target));
    console.log(JSON.stringify({ path: target, ...summary }, null, 2));
  } catch (error) {
    console.error(`[audit-core verify] FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
