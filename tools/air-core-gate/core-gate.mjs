// Unified-core wasm export gate (pure Node, no third-party deps):
// validates a wasm binary claimed to be THE unified core artifact:
//
//   1. header magic `\0asm` + version 1
//   2. zero imports (any kind, incl. imported memories/functions/globals/tables)
//   3. exactly one memory in total (imported + defined), memory32, not shared
//   4. exact expected export set: the 112 names pinned in EXPECTED_EXPORTS
//      (107 function exports already shipped by the four current kernels,
//      deduplicated, plus air_core_abi_version / air_core_capabilities,
//      plus the host exports memory / __data_end / __heap_base), compared
//      by name AND kind; missing / extra / kind-mismatch / duplicates all fail
//   5. canonical section order (custom sections anywhere; datacount in
//      its spec slot between element and code), every export index inside
//      its index space (imported + defined counts per kind; on a clean
//      parse an absent defining section means defined = 0), and every
//      function/import type index inside the type index space, so
//      binaries no engine can instantiate never pass the static gate
//   6. optional brotli twin (.wasm.br): existence (mode-dependent), brotli
//      round-trip byte identity (length + sha256) and size summary
//   7. optional ABI probe: instantiate with no imports and call
//      air_core_abi_version() / air_core_capabilities()
//
// The wasm structure is read with a small hand-rolled section parser
// (LEB128, section bounds, singleton-section uniqueness, section order,
// export indexes) instead of relying
// on WebAssembly.Module alone, so truncated/corrupt binaries produce coded,
// deterministic failures and import/memory counts include imported entries
// that Module.exports/imports summaries would not fully describe. The test
// suite cross-checks the parser against WebAssembly.Module on every
// committed dist wasm.
//
// Fail-closed contract: any check that cannot be positively verified
// (parse error, missing data, decompress error, probe error) is a failure.
// `pass` is the AND of all checks; nothing is ever synthesised as 0/ok.
//
// Determinism: the report contains no timestamps and no absolute paths
// (callers pass short labels); arrays are sorted or in fixed order, so the
// same input bytes + options always yield byte-identical JSON.
//
// Evidence level: L1-static-bytes. The optional probe instantiates the
// module in Node, which proves the two air_core_* entry points are callable
// there; it does not prove browser/wx loading behaviour.

import crypto from 'node:crypto';
import { brotliDecompressSync } from 'node:zlib';

export const GATE_SCHEMA = 'air-core-gate-report/1';
export const EVIDENCE_LEVEL = 'L1-static-bytes';

export const EXIT_PASS = 0;
export const EXIT_GATE_FAIL = 1;
export const EXIT_STRUCTURAL_ERROR = 2;

export const WASM_MAGIC = Object.freeze([0x00, 0x61, 0x73, 0x6d]); // "\0asm"
export const WASM_VERSION = 1;

const SECTION_NAMES = new Map([
  [0, 'custom'], [1, 'type'], [2, 'import'], [3, 'function'], [4, 'table'],
  [5, 'memory'], [6, 'global'], [7, 'export'], [8, 'start'], [9, 'element'],
  [10, 'code'], [11, 'data'], [12, 'datacount'],
]);

const EXPORT_KIND_NAMES = ['function', 'table', 'memory', 'global'];
const EXPORT_KIND_CODES = new Map(EXPORT_KIND_NAMES.map((k, i) => [k, i]));
const EXPORT_KIND_SET = new Set(EXPORT_KIND_NAMES);

// Namespace grouping used in the report. `fs_` is the font-shaper namespace
// as shipped today; an M94 unified-core rename (e.g. air_font_*) must update
// EXPECTED_EXPORTS below (or pass --expect-file) rather than silently pass.
function namespaceOf(name) {
  if (name === 'memory' || name === '__data_end' || name === '__heap_base') return 'host';
  if (name.startsWith('air_core_')) return 'core';
  if (name.startsWith('air_layout_')) return 'layout';
  if (name.startsWith('air_style_')) return 'style';
  if (name.startsWith('air_render_')) return 'render';
  if (name.startsWith('fs_')) return 'font';
  return 'other';
}

function fnEntries(names) {
  return names.map((name) => ({ name, kind: 'function' }));
}

// The pinned unified-core export surface (112 entries). Composition:
//   core   2  air_core_abi_version, air_core_capabilities (new, M94)
//   layout 34 air_layout_*  (crates/audit-layout-kernel/dist, current)
//   style  15 air_style_*   (crates/audit-style-kernel/dist, current)
//   render 43 air_render_*  (crates/audit-render-plan-kernel/dist, current, incl. air_render_item_matrix_stride_floats)
//   font   15 fs_*          (crates/audit-font-shaper/dist, current)
//   host   3  memory, __data_end, __heap_base
// The test suite anchors this list to the four committed dist wasm export
// tables (union + the two air_core_* functions) so any drift turns red.
export const EXPECTED_EXPORTS = Object.freeze([
  ...fnEntries([
    'air_core_abi_version',
    'air_core_capabilities',
  ]),
  ...fnEntries([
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
    'air_layout_stage_text_run',
    'air_layout_sticky_count',
    'air_layout_sticky_ptr',
    'air_layout_touched_count',
    'air_layout_touched_ptr',
    'air_layout_touched_range_count',
    'air_layout_touched_range_stride',
    'air_layout_touched_ranges_ptr',
    'air_layout_touched_stride',
    'air_layout_set_tree_flat_styles',
  ]),
  ...fnEntries([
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
  ]),
  ...fnEntries([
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
  ]),
  ...fnEntries([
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
  ]),
  Object.freeze({ name: 'memory', kind: 'memory' }),
  Object.freeze({ name: '__data_end', kind: 'global' }),
  Object.freeze({ name: '__heap_base', kind: 'global' }),
].map((e) => Object.freeze({ name: e.name, kind: e.kind, namespace: namespaceOf(e.name) })));

export const EXPECTED_EXPORT_COUNT = EXPECTED_EXPORTS.length; // 112

export function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function summarizeBytes(originalBytes, compressedBytes) {
  if (!Number.isInteger(originalBytes) || originalBytes < 0) throw new RangeError('originalBytes 必须是非负整数');
  if (!Number.isInteger(compressedBytes) || compressedBytes < 0) throw new RangeError('compressedBytes 必须是非负整数');
  const savedBytes = originalBytes - compressedBytes;
  const ratio = originalBytes === 0 ? 0 : compressedBytes / originalBytes;
  return {
    originalBytes,
    compressedBytes,
    savedBytes,
    ratio: Math.round(ratio * 10000) / 10000,
    savedPercent: Math.round((1 - ratio) * 10000) / 100,
  };
}

// ---------------------------------------------------------------------------
// Expected-list handling (--expect-file and the built-in pin share this shape)
// ---------------------------------------------------------------------------

// Normalise a user/built-in expected list into frozen {name, kind|null,
// namespace} entries. Bare "name" entries leave kind=null (name-only match);
// "name:kind" pins the kind. Throws TypeError/Error on any malformed input
// (empty list, duplicates by name, unknown kind, non-string entries).
export function normalizeExpectedList(list, label = 'expected') {
  if (!Array.isArray(list) || list.length === 0) {
    throw new TypeError(`${label} 必须是非空数组`);
  }
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    let name;
    let kind = null;
    if (typeof raw === 'string') {
      const colon = raw.lastIndexOf(':');
      // Only treat ":kind" as a suffix when it is a known kind word; export
      // names never contain ':' in practice, and treating any colon-tail as
      // a kind would misparse names like "a:b" — those fail closed below.
      if (colon > 0 && EXPORT_KIND_SET.has(raw.slice(colon + 1))) {
        name = raw.slice(0, colon);
        kind = raw.slice(colon + 1);
      } else if (colon >= 0) {
        throw new Error(`${label} 条目含未识别的 kind 后缀（仅支持 ${EXPORT_KIND_NAMES.join('|')}）：${raw}`);
      } else {
        name = raw;
      }
    } else if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      name = raw.name;
      kind = raw.kind ?? null;
      if (kind !== null && !EXPORT_KIND_SET.has(kind)) {
        throw new Error(`${label} 条目 kind 必须是 ${EXPORT_KIND_NAMES.join('|')}：${JSON.stringify(raw)}`);
      }
    } else {
      throw new TypeError(`${label} 条目必须是字符串或 {name, kind} 对象：${String(raw)}`);
    }
    if (typeof name !== 'string' || name.length === 0) {
      throw new TypeError(`${label} 条目 name 必须是非空字符串：${JSON.stringify(raw)}`);
    }
    if (seen.has(name)) throw new Error(`${label} 条目重复（按 name）：${name}`);
    seen.add(name);
    out.push(Object.freeze({ name, kind, namespace: namespaceOf(name) }));
  }
  return Object.freeze(out);
}

// Parse an --expect-file document: either a bare JSON array of entries, or
// { "exports": [...] }. Extra top-level fields are ignored so future schema
// revisions stay forward-compatible; the exports list itself is strict.
export function parseExpectFileDocument(doc, label = 'expect-file') {
  if (Array.isArray(doc)) return normalizeExpectedList(doc, label);
  if (doc !== null && typeof doc === 'object' && Array.isArray(doc.exports)) {
    return normalizeExpectedList(doc.exports, label);
  }
  throw new TypeError(`${label} 必须是条目数组或含 exports 数组的对象`);
}

// ---------------------------------------------------------------------------
// Hand-rolled wasm binary parser
// ---------------------------------------------------------------------------

class ParseFailure extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function asBytes(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof Uint8Array) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  throw new TypeError('bytes 必须是 Buffer/Uint8Array');
}

class Reader {
  constructor(buf, start, end) {
    this.buf = buf;
    this.pos = start;
    this.end = end;
  }

  remaining() { return this.end - this.pos; }

  byte(what) {
    if (this.pos >= this.end) throw new ParseFailure('truncated', `unexpected end of wasm while reading ${what}`);
    const v = this.buf[this.pos];
    this.pos += 1;
    return v;
  }

  // Unsigned LEB128, wasm u32 semantics: at most 5 bytes, value fits u32.
  // Non-minimal encodings (leading zero groups) are accepted, matching the
  // in-place patch encodings this project already produces.
  uleb(what) {
    let value = 0;
    let shift = 0;
    for (let i = 0; i < 5; i += 1) {
      const b = this.byte(what);
      if (i === 4 && (b & 0xf0) !== 0) {
        throw new ParseFailure('leb-overflow', `${what}: LEB128 编码溢出 u32（第 5 字节高位非零）`);
      }
      value += (b & 0x7f) * (2 ** shift);
      if ((b & 0x80) === 0) return value;
      shift += 7;
    }
    throw new ParseFailure('leb-overflow', `${what}: LEB128 编码超过 5 字节`);
  }

  name(what) {
    const len = this.uleb(`${what} name length`);
    if (len > this.remaining()) {
      throw new ParseFailure('truncated', `${what}: 名称长度 ${len} 超出剩余 ${this.remaining()} 字节`);
    }
    const slice = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(slice);
    } catch {
      throw new ParseFailure('invalid-utf8', `${what}: 名称不是合法 UTF-8`);
    }
  }

  limits(what) {
    const flags = this.byte(`${what} limits flags`);
    const hasMax = (flags & 0x01) !== 0;
    const shared = (flags & 0x02) !== 0;
    const memory64 = (flags & 0x04) !== 0;
    if ((flags & 0xf8) !== 0) {
      throw new ParseFailure('invalid-limits', `${what}: limits flags 含保留位（flags=${flags}）`);
    }
    const min = this.uleb(`${what} limits min`);
    const max = hasMax ? this.uleb(`${what} limits max`) : null;
    return { flags, min, max, shared, memory64 };
  }

  done(what) {
    if (this.pos !== this.end) {
      throw new ParseFailure('section-trailing-bytes', `${what}: 节内剩余 ${this.remaining()} 字节未消费`);
    }
  }

  skipBytes(n, what) {
    if (n > this.remaining()) {
      throw new ParseFailure('truncated', `${what}: 需要 ${n} 字节，剩余仅 ${this.remaining()}`);
    }
    this.pos += n;
  }

  // Walk one signed LEB128 (<= 10 bytes, s64/input-global operand shape)
  // without decoding its value; only the byte count matters for the
  // count-only global-init scan above.
  slebToEnd(what) {
    for (let i = 0; i < 10; i += 1) {
      const b = this.byte(what);
      if ((b & 0x80) === 0) return;
    }
    throw new ParseFailure('leb-overflow', `${what}: signed LEB128 超过 10 字节`);
  }

  // Walk one heap-type operand for ref.null (0xd0): a single negative
  // s33 encodes abstract heap types (func/extern/any/...), while a
  // non-negative value is a type index. Only the byte count matters for
  // the count-only global-init scan, so reuse the sLEB walk.
  heapTypeToEnd(what) {
    this.slebToEnd(what);
  }
}

function parseImportSection(r, out) {
  const count = r.uleb('import count');
  for (let i = 0; i < count; i += 1) {
    const moduleName = r.name(`import[${i}] module`);
    const name = r.name(`import[${i}] name`);
    const kindCode = r.byte(`import[${i}] kind`);
    const kind = EXPORT_KIND_NAMES[kindCode];
    if (kind === undefined) {
      throw new ParseFailure('invalid-import-kind', `import[${i}] ${moduleName}.${name}: 未知 kind code ${kindCode}`);
    }
    const entry = { module: moduleName, name, kind };
    if (kind === 'function') {
      entry.typeIndex = r.uleb(`import[${i}] type index`);
    } else if (kind === 'table') {
      entry.elementType = r.byte(`import[${i}] element type`);
      entry.limits = r.limits(`import[${i}] ${moduleName}.${name}`);
    } else if (kind === 'memory') {
      entry.limits = r.limits(`import[${i}] ${moduleName}.${name}`);
      out.memories.push({ imported: true, module: moduleName, name, ...entry.limits });
    } else if (kind === 'global') {
      entry.globalType = r.byte(`import[${i}] global type`);
      entry.mutable = r.byte(`import[${i}] global mutability`);
    }
    out.imports.push(entry);
  }
  r.done('import section');
}

function parseMemorySection(r, out) {
  const count = r.uleb('memory count');
  for (let i = 0; i < count; i += 1) {
    out.memories.push({ imported: false, ...r.limits(`memory[${i}]`) });
  }
  r.done('memory section');
  out.counts.defined.memory = count;
}

// Count-only parses of the sections that define the remaining index
// spaces (function/table/global). Bodies are deliberately NOT walked:
// only the leading count vector matters for export-index validation, and
// deep body validation stays with the platform loader. Function type
// indexes are additionally recorded so they can be range-checked against
// the type-section count (a function declared with a type index outside
// the type space is rejected by every engine at compile time).
function parseFunctionSection(r, out) {
  const count = r.uleb('function count');
  const typeIndexes = [];
  for (let i = 0; i < count; i += 1) {
    typeIndexes.push(r.uleb(`function[${i}] type index`));
  }
  r.done('function section');
  out.counts.defined.function = count;
  out.functionTypeIndexes = typeIndexes;
}

function parseTableSection(r, out) {
  const count = r.uleb('table count');
  for (let i = 0; i < count; i += 1) {
    const elemByte = r.byte(`table[${i}] element type`);
    if (elemByte !== 0x70 && elemByte !== 0x6f) {
      throw new ParseFailure('invalid-table-elemtype', `table[${i}]: 未知元素类型字节 0x${elemByte.toString(16)}`);
    }
    r.limits(`table[${i}]`);
  }
  r.done('table section');
  out.counts.defined.table = count;
}

function parseGlobalSection(r, out) {
  const count = r.uleb('global count');
  for (let i = 0; i < count; i += 1) {
    r.byte(`global[${i}] type`);
    const mutability = r.byte(`global[${i}] mutability`);
    if (mutability !== 0x00 && mutability !== 0x01) {
      throw new ParseFailure('invalid-global-mutability', `global[${i}]: mutability 字节必须是 0x00/0x01，收到 0x${mutability.toString(16)}`);
    }
    // init expression: constant instructions terminated by `end` (0x0b).
    // Covers the single-value const forms (*.const, global.get, ref.null,
    // ref.func), the extended-const integer arithmetic the platform
    // accepts in constant expressions (i32/i64 add/sub/mul only -- f32/f64
    // arithmetic and all other operators are rejected by the platform in
    // const context, verified against WebAssembly.Module), and v128.const
    // (0xfd-prefixed: u32 lane-subopcode 12 + 16 payload bytes). A nested
    // block opcode cannot appear in a constant expression, so a flat scan
    // to the terminator is a sound count-only walk; any other opcode fails
    // closed as unsupported-global-init rather than risking a long-skip
    // desync past `end`.
    let terminated = false;
    while (r.remaining() > 0) {
      const op = r.byte(`global[${i}] init opcode`);
      if (op === 0x0b) { terminated = true; break; }
      if (op === 0x41 || op === 0x42) r.slebToEnd(`global[${i}] i32/i64.const operand`);
      else if (op === 0x43) r.skipBytes(4, `global[${i}] f32.const operand`);
      else if (op === 0x44) r.skipBytes(8, `global[${i}] f64.const operand`);
      else if (op === 0x23) r.uleb(`global[${i}] global.get index`);
      else if (op === 0xd0) r.heapTypeToEnd(`global[${i}] ref.null heap type`);
      else if (op === 0xd2) r.uleb(`global[${i}] ref.func index`);
      else if (op === 0x6a || op === 0x6b || op === 0x6c || op === 0x7c || op === 0x7d || op === 0x7e) {
        // extended-const: i32.add/sub/mul (0x6a/6b/6c), i64.add/sub/mul (0x7c/7d/7e)
      } else if (op === 0xfd) {
        const lane = r.uleb(`global[${i}] v128.const lane subopcode`);
        if (lane !== 12) {
          throw new ParseFailure('unsupported-global-init', `global[${i}]: init 表达式含未支持的 0xfd 子操作码 ${lane}（仅 v128.const=12 合法于常量表达式）`);
        }
        r.skipBytes(16, `global[${i}] v128.const payload`);
      } else {
        throw new ParseFailure('unsupported-global-init', `global[${i}]: init 表达式含未支持的操作码 0x${op.toString(16)}`);
      }
    }
    if (!terminated) {
      throw new ParseFailure('truncated', `global[${i}]: init 表达式提前结束，未见 end`);
    }
  }
  r.done('global section');
  out.counts.defined.global = count;
}

function parseExportSection(r, out) {
  const count = r.uleb('export count');
  for (let i = 0; i < count; i += 1) {
    const name = r.name(`export[${i}]`);
    const kindCode = r.byte(`export[${i}] ${name} kind`);
    const kind = EXPORT_KIND_NAMES[kindCode];
    if (kind === undefined) {
      throw new ParseFailure('invalid-export-kind', `export[${i}] ${name}: 未知 kind code ${kindCode}`);
    }
    const index = r.uleb(`export[${i}] ${name} index`);
    out.exports.push({ name, kind, index });
  }
  r.done('export section');
}

// Parse a wasm binary. Never throws on malformed binary content (only on a
// non-bytes argument): problems are reported in `errors` as {code, message}
// and whichever fields were decoded before the failure are retained.
export function parseWasm(bytesInput) {
  const buf = asBytes(bytesInput);
  const out = {
    header: { magicOk: false, version: null, versionOk: false },
    sections: [],
    imports: [],
    memories: [],
    exports: [],
    errors: [],
    // Index-space totals actually measured by the parser:
    //   defined counts come from the count vectors of sections
    //   3/4/5/6; null while a section never parsed. On a CLEAN parse an
    //   absent section provably means defined = 0, so validation treats
    //   null as 0 in that case (P1-A); on a failed parsevalidation is
    //   skipped because counts are unknown (the `parse` check fails
    //   closed meanwhile).
    //   imported counts come from the fully decoded import entries.
    counts: {
      imported: { function: 0, table: 0, memory: 0, global: 0 },
      defined: { function: null, table: null, memory: null, global: null },
    },
    // Defined-function type indexes (section 3 entries, in order) and the
    // type-section count, for the type-index range check. Both stay null
    // until their section has been read; an absent type section on a clean
    // parse means typeCount = 0.
    functionTypeIndexes: null,
    typeCount: null,
    // Import entries whose type index falls outside the type space
    // ({module, name, typeIndex, spaceSize}); only computed on clean parse.
    importTypeIndexErrors: [],
    // Canonical section-order violations (empty on well-formed input).
    sectionOrderErrors: [],
    // Export entries whose index falls outside its index space
    // ({name, kind, index, spaceSize}); only computed on a clean parse,
    // where an absent defining section counts as defined = 0.
    // Defined functions whose type index falls outside the type space
    // ({index, name, typeIndex, spaceSize, kind:'function'}); only
    // computed on a clean parse.
    exportIndexErrors: [],
  };
  const fail = (code, message) => { out.errors.push({ code, message }); };

  if (buf.length < 8) {
    fail('truncated-header', `wasm 头不足 8 字节（实际 ${buf.length}）`);
    return out;
  }
  out.header.magicOk = WASM_MAGIC.every((b, i) => buf[i] === b);
  if (!out.header.magicOk) fail('bad-magic', '缺少 \\0asm magic');
  out.header.version = buf.readUInt32LE(4);
  out.header.versionOk = out.header.version === WASM_VERSION;
  if (!out.header.versionOk) {
    fail('bad-version', `wasm version 必须是 ${WASM_VERSION}，收到 ${out.header.version}`);
  }
  if (!out.header.magicOk || !out.header.versionOk) return out;

  const seenSingleton = new Set();
  // Canonical rank: datacount (12) sits between element (9) and code (10)
  // in the spec grammar, so raw-id monotonicity would false-positive on
  // legal 9,12,10,11 modules. Custom sections (0) may appear anywhere.
  const SECTION_RANK = new Map([
    [1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6],
    [7, 7], [8, 8], [9, 9], [12, 10], [10, 11], [11, 12],
  ]);
  let lastRank = 0;
  let lastSectionLabel = 'header';
  const sectionOrder = (id) => {
    if (id === 0) return;
    const rank = SECTION_RANK.get(id);
    if (rank <= lastRank) {
      out.sectionOrderErrors.push({
        code: 'section-order',
        message: `section ${id} (${SECTION_NAMES.get(id)}) 出现在 ${lastSectionLabel} 之后，违反规范节序（非 custom 节必须按 type/import/function/table/memory/global/export/start/element/datacount/code/data 顺序）`,
      });
      return;
    }
    lastRank = rank;
    lastSectionLabel = `section ${id} (${SECTION_NAMES.get(id)})`;
  };
  let pos = 8;
  try {
    while (pos < buf.length) {
      const r = new Reader(buf, pos, buf.length);
      const id = r.uleb('section id');
      const size = r.uleb(`section ${id} size`);
      if (!SECTION_NAMES.has(id)) {
        throw new ParseFailure('unknown-section', `未知 section id ${id}`);
      }
      if (size > r.remaining()) {
        throw new ParseFailure(
          'truncated-section',
          `section ${id} (${SECTION_NAMES.get(id)}) 声明 ${size} 字节，剩余仅 ${r.remaining()} 字节`,
        );
      }
      const sectionEnd = r.pos + size;
      out.sections.push({ id, name: SECTION_NAMES.get(id), size });
      sectionOrder(id);
      if (id !== 0) {
        if (seenSingleton.has(id)) {
          throw new ParseFailure('duplicate-section', `section ${id} (${SECTION_NAMES.get(id)}) 重复出现`);
        }
        seenSingleton.add(id);
      }
      const sr = new Reader(buf, r.pos, sectionEnd);
      if (id === 1) {
        // Count-only type-section read: only the entry count matters for
        // the function/import type-index range check, so the functypes
        // themselves are not walked (deep body validation stays with the
        // platform loader). The section is not required to be consumed
        // here; `done` is deliberately not enforced for this section.
        out.typeCount = sr.uleb('type count');
      }
      else if (id === 2) parseImportSection(sr, out);
      else if (id === 3) parseFunctionSection(sr, out);
      else if (id === 4) parseTableSection(sr, out);
      else if (id === 5) parseMemorySection(sr, out);
      else if (id === 6) parseGlobalSection(sr, out);
      else if (id === 7) parseExportSection(sr, out);
      pos = sectionEnd;
    }
  } catch (err) {
    if (err instanceof ParseFailure) fail(err.code, err.message);
    else throw err;
  }

  // Imported index-space sizes: only the fully decoded import entries
  // count, so a truncated import section can never shrink the space and
  // fabricate a spurious out-of-range (the `parse` check fails meanwhile).
  for (const imp of out.imports) out.counts.imported[imp.kind] += 1;

  // Export-index validation (the static gate must never bless a binary
  // no engine can instantiate). Only computed on a CLEAN parse: then an
  // absent defining section provably means defined = 0, so validation
  // runs against imported + 0 for that kind instead of being skipped
  // (P1-A: a 112-export module with no function/global section at all is
  // rejected by every engine and must fail closed here). On a failed
  // parse the counts are unknown, so validation is skipped and the
  // `parse` check already fails closed meanwhile. Note datacount (12) is
  // legal both before element (9) and after code (10), and its position
  // relative to those does not affect any index space -- section-order
  // is intentionally not a hard parse error, it is a gate failure.
  if (out.errors.length === 0) {
    const spaces = {
      function: out.counts.imported.function + (out.counts.defined.function ?? 0),
      table: out.counts.imported.table + (out.counts.defined.table ?? 0),
      memory: out.counts.imported.memory + (out.counts.defined.memory ?? 0),
      global: out.counts.imported.global + (out.counts.defined.global ?? 0),
    };
    for (const e of out.exports) {
      const spaceSize = spaces[e.kind];
      if (!(e.index >= 0 && e.index < spaceSize)) {
        out.exportIndexErrors.push({ name: e.name, kind: e.kind, index: e.index, spaceSize });
      }
    }
    // Function type-index validation: every defined (and imported)
    // function's type index must fall inside the type space. An absent
    // type section on a clean parse means typeCount = 0. Defined
    // violations are appended to exportIndexErrors ({name: null,
    // kind:'function', index: defined position, typeIndex, spaceSize})
    // so the existing `export-index-out-of-range` failure/summary covers
    // them deterministically; imported violations go to
    // importTypeIndexErrors (the module already fails the zero-import
    // check, this pins the divergence from the platform in both
    // directions).
    const typeSpaceSize = out.typeCount ?? 0;
    if (out.functionTypeIndexes !== null) {
      for (let i = 0; i < out.functionTypeIndexes.length; i += 1) {
        const typeIndex = out.functionTypeIndexes[i];
        if (!(typeIndex >= 0 && typeIndex < typeSpaceSize)) {
          out.exportIndexErrors.push({
            name: null, kind: 'function', index: i, typeIndex, spaceSize: typeSpaceSize,
          });
        }
      }
    }
    for (const imp of out.imports) {
      if (imp.kind !== 'function') continue;
      if (!(imp.typeIndex >= 0 && imp.typeIndex < typeSpaceSize)) {
        out.importTypeIndexErrors.push({
          module: imp.module, name: imp.name, typeIndex: imp.typeIndex, spaceSize: typeSpaceSize,
        });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Brotil twin evaluation (bytes-level; caller supplies the twin bytes)
// ---------------------------------------------------------------------------

function evaluateBrTwin({ mode, label, twinBytes, originalBytes }) {
  const base = {
    mode,
    label: label ?? null,
    status: 'disabled',
    bytes: null,
    sha256: null,
    originalBytes: null,
    compressedBytes: null,
    savedBytes: null,
    ratio: null,
    savedPercent: null,
    roundTripOk: false,
    decompressedBytes: null,
  };
  if (mode === 'off') return { twin: base, ok: true, failures: [] };
  if (twinBytes === undefined || twinBytes === null) {
    if (mode === 'required') {
      return {
        twin: { ...base, status: 'missing-required' },
        ok: false,
        failures: [{ code: 'br-twin-missing', message: '要求的 .wasm.br twin 不存在' }],
      };
    }
    return { twin: { ...base, status: 'absent' }, ok: true, failures: [] };
  }
  const twin = asBytes(twinBytes);
  const summary = summarizeBytes(originalBytes.length, twin.length);
  let decompressed;
  try {
    decompressed = brotliDecompressSync(twin);
  } catch (err) {
    return {
      twin: { ...base, status: 'decompress-failed', bytes: twin.length, sha256: sha256Hex(twin), ...summary },
      ok: false,
      failures: [{ code: 'br-decompress-failed', message: `brotli 解压 twin 失败：${err.message}` }],
    };
  }
  const roundTripOk =
    decompressed.length === originalBytes.length && sha256Hex(decompressed) === sha256Hex(originalBytes);
  return {
    twin: {
      ...base,
      status: roundTripOk ? 'ok' : 'mismatch',
      bytes: twin.length,
      sha256: sha256Hex(twin),
      ...summary,
      roundTripOk,
      decompressedBytes: decompressed.length,
    },
    ok: roundTripOk,
    failures: roundTripOk ? [] : [{
      code: 'br-roundtrip-mismatch',
      message: `twin 解压结果与原始 wasm 不一致（解压 ${decompressed.length}B / 原始 ${originalBytes.length}B）`,
    }],
  };
}

// ---------------------------------------------------------------------------
// Gate evaluation
// ---------------------------------------------------------------------------

function compareExports(actual, expected) {
  const actualByName = new Map();
  const duplicates = [];
  for (const e of actual) {
    if (actualByName.has(e.name)) duplicates.push(e.name);
    else actualByName.set(e.name, e);
  }
  const expectedByName = new Map(expected.map((e) => [e.name, e]));
  const missing = [];
  const kindMismatches = [];
  for (const exp of expected) {
    const act = actualByName.get(exp.name);
    if (!act) { missing.push(exp.name); continue; }
    if (exp.kind !== null && act.kind !== exp.kind) {
      kindMismatches.push({ name: exp.name, expected: exp.kind, actual: act.kind });
    }
  }
  const extra = [...actualByName.keys()].filter((n) => !expectedByName.has(n)).sort();
  missing.sort();
  duplicates.sort();
  kindMismatches.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const namespaces = {};
  for (const exp of expected) {
    const ns = namespaces[exp.namespace] ??= { expected: 0, present: 0 };
    ns.expected += 1;
    if (actualByName.has(exp.name)) ns.present += 1;
  }
  const sortedNamespaces = {};
  for (const key of Object.keys(namespaces).sort()) sortedNamespaces[key] = namespaces[key];

  return {
    expectedCount: expected.length,
    actualCount: actual.length,
    uniqueActualCount: actualByName.size,
    missing,
    extra,
    kindMismatches,
    duplicates,
    namespaces: sortedNamespaces,
  };
}

async function runAbiProbe(bytes, parsedExports) {
  const probe = { status: 'skipped', abiVersion: null, capabilities: null, error: null };
  const byName = new Map(parsedExports.map((e) => [e.name, e]));
  for (const requiredName of ['air_core_abi_version', 'air_core_capabilities']) {
    const entry = byName.get(requiredName);
    if (!entry || entry.kind !== 'function') {
      probe.status = 'missing-export';
      probe.error = `${requiredName} 未作为 function 导出，探针无法执行`;
      return probe;
    }
  }
  try {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const abiVersion = instance.exports.air_core_abi_version();
    const capabilities = instance.exports.air_core_capabilities();
    if (!Number.isSafeInteger(abiVersion) || abiVersion < 0 ||
        !Number.isSafeInteger(capabilities) || capabilities < 0) {
      probe.status = 'invalid-return';
      probe.error = `air_core_* 返回值必须是 非负安全整数，收到 abiVersion=${String(abiVersion)} capabilities=${String(capabilities)}`;
      return probe;
    }
    probe.status = 'ok';
    probe.abiVersion = abiVersion;
    probe.capabilities = capabilities;
    return probe;
  } catch (err) {
    probe.status = 'instantiate-failed';
    probe.error = err.message;
    return probe;
  }
}

// Evaluate the full gate. Options:
//   expected   normalized expected list (default EXPECTED_EXPORTS)
//   inputLabel short label stored in the report (default 'input.wasm')
//   brMode     'auto' | 'required' | 'off' (default 'auto')
//   brBytes    twin bytes, or undefined when the twin is absent
//   brLabel    short label for the twin (default derived from inputLabel)
//   probeAbi   when true, instantiate and call air_core_* (default false)
// Never throws on malformed wasm/twin bytes; throws TypeError only on
// API misuse (bad option types, un-normalised expected entries).
export async function evaluateCoreGate(bytesInput, options = {}) {
  const bytes = asBytes(bytesInput);
  // Accept either raw entries (strings / {name, kind?} objects) or an
  // already-normalised list; always re-normalise so API misuse (duplicates,
  // bad kinds, non-object entries) fails loudly instead of passing vacuously.
  const rawExpected = options.expected ?? EXPECTED_EXPORTS;
  if (!Array.isArray(rawExpected)) {
    throw new TypeError('evaluateCoreGate expected 必须是数组（字符串或 {name, kind} 条目）');
  }
  const expected = normalizeExpectedList(
    rawExpected.map((e) => {
      if (typeof e === 'string') return e;
      if (e !== null && typeof e === 'object' && !Array.isArray(e)) {
        return e.kind ? { name: e.name, kind: e.kind } : { name: e.name };
      }
      return e; // let normalizeExpectedList produce the precise error
    }),
    'evaluateCoreGate expected',
  );
  const brMode = options.brMode ?? 'auto';
  if (!['auto', 'required', 'off'].includes(brMode)) {
    throw new TypeError(`brMode 必须是 auto|required|off，收到：${String(brMode)}`);
  }
  const inputLabel = options.inputLabel ?? 'input.wasm';
  const brLabel = options.brLabel ?? `${inputLabel}.br`;

  const parsed = parseWasm(bytes);
  const failures = [];
  const checks = [];
  const addCheck = (name, ok, detail) => {
    checks.push({ name, ok: ok === true, detail });
    return ok === true;
  };

  // 1. header
  const headerOk = parsed.header.magicOk && parsed.header.versionOk;
  addCheck('header', headerOk,
    headerOk ? `magic \\0asm + version ${parsed.header.version}`
      : `magicOk=${parsed.header.magicOk} version=${parsed.header.version}`);
  for (const e of parsed.errors) {
    if (e.code === 'bad-magic' || e.code === 'bad-version' || e.code === 'truncated-header') {
      failures.push({ code: e.code, message: e.message });
    }
  }

  // 1b. structural parse integrity (truncated/corrupt sections etc.)
  const parseErrors = parsed.errors.filter((e) => !['bad-magic', 'bad-version', 'truncated-header'].includes(e.code));
  addCheck('parse', parsed.errors.length === 0,
    parsed.errors.length === 0
      ? `${parsed.sections.length} sections`
      : `${parsed.errors.length} parse error(s): ${parsed.errors.map((e) => e.code).join(',')}`);
  for (const e of parseErrors) failures.push({ code: `parse:${e.code}`, message: e.message });

  // 2. zero imports
  const importsOk = parsed.imports.length === 0;
  addCheck('imports', importsOk,
    importsOk ? '0 imports'
      : `${parsed.imports.length} import(s): ${parsed.imports.map((i) => `${i.module}.${i.name}:${i.kind}`).join(',')}`);
  if (!importsOk) {
    failures.push({ code: 'imports-present', message: `期望 0 imports，实际 ${parsed.imports.length}` });
  }

  // 3. single memory (imported + defined), memory32, not shared
  const exportedMemories = parsed.exports.filter((e) => e.kind === 'memory').length;
  const memoryBadFlags = parsed.memories.filter((m) => m.memory64 || m.shared);
  const memoryCountOk = parsed.memories.length === 1;
  // Fail closed when parsing failed before the memory section was read:
  // an unknown memory count must not pass as "exactly one".
  const memoryOk = memoryCountOk && memoryBadFlags.length === 0 && parseErrors.length === 0;
  addCheck('memory', memoryOk,
    `memories=${parsed.memories.length} exportedMemories=${exportedMemories}` +
    (memoryBadFlags.length > 0 ? ` unsupportedFlags=${memoryBadFlags.map((m) => `${m.memory64 ? 'memory64' : ''}${m.shared ? 'shared' : ''}`).join(',')}` : ''));
  if (parsed.memories.length !== 1) {
    failures.push({ code: 'memory-count', message: `期望恰好 1 个 memory（导入+定义合计），实际 ${parsed.memories.length}` });
  }
  if (memoryBadFlags.length > 0) {
    failures.push({ code: 'memory-flags', message: '统一核心 memory 必须是 memory32 且非 shared' });
  }

  // 4. exact export set
  const exportCompare = compareExports(parsed.exports, expected);
  const exportsOk =
    exportCompare.missing.length === 0 &&
    exportCompare.extra.length === 0 &&
    exportCompare.kindMismatches.length === 0 &&
    exportCompare.duplicates.length === 0 &&
    parseErrors.length === 0;
  addCheck('exports', exportsOk,
    `expected=${exportCompare.expectedCount} actual=${exportCompare.actualCount} ` +
    `missing=${exportCompare.missing.length} extra=${exportCompare.extra.length} ` +
    `kindMismatch=${exportCompare.kindMismatches.length} duplicates=${exportCompare.duplicates.length}`);
  if (exportCompare.missing.length > 0) {
    failures.push({ code: 'exports-missing', message: `缺失 ${exportCompare.missing.length} 个导出：${exportCompare.missing.join(',')}` });
  }
  if (exportCompare.extra.length > 0) {
    failures.push({ code: 'exports-extra', message: `多余 ${exportCompare.extra.length} 个导出：${exportCompare.extra.join(',')}` });
  }
  if (exportCompare.kindMismatches.length > 0) {
    failures.push({
      code: 'exports-kind-mismatch',
      message: exportCompare.kindMismatches.map((m) => `${m.name} expected=${m.expected} actual=${m.actual}`).join('; '),
    });
  }
  if (exportCompare.duplicates.length > 0) {
    failures.push({ code: 'exports-duplicate', message: `重复导出：${exportCompare.duplicates.join(',')}` });
  }

  // 4b. section order + export indexes (binaries no engine can load must
  // not pass the default static gate even when the name+kind set matches).
  const structureOk = parsed.sectionOrderErrors.length === 0 && parsed.exportIndexErrors.length === 0;
  addCheck('structure', structureOk,
    `sectionOrderErrors=${parsed.sectionOrderErrors.length} exportIndexErrors=${parsed.exportIndexErrors.length}`);
  for (const e of parsed.sectionOrderErrors) {
    failures.push({ code: 'section-order', message: e.message });
  }
  if (parsed.exportIndexErrors.length > 0) {
    failures.push({
      code: 'export-index-out-of-range',
      message: parsed.exportIndexErrors
        .map((e) => (e.name === null
          ? `function[${e.index}] typeIndex=${e.typeIndex} space=${e.spaceSize}`
          : `${e.name}:${e.kind} index=${e.index} space=${e.spaceSize}`))
        .join('; '),
    });
  }

  // 5. brotli twin
  const { twin, ok: twinOk, failures: twinFailures } = evaluateBrTwin({
    mode: brMode,
    label: brMode === 'off' ? null : brLabel,
    twinBytes: options.brBytes,
    originalBytes: bytes,
  });
  addCheck('brTwin', twinOk, `mode=${twin.mode} status=${twin.status} bytes=${twin.bytes ?? 'n/a'}`);
  failures.push(...twinFailures);

  // 6. optional ABI probe
  let abiProbe = null;
  if (options.probeAbi === true) {
    abiProbe = await runAbiProbe(bytes, parsed.exports);
    const probeOk = abiProbe.status === 'ok';
    addCheck('abiProbe', probeOk, `status=${abiProbe.status}${abiProbe.error ? `: ${abiProbe.error}` : ''}`);
    if (!probeOk) failures.push({ code: `abi-probe:${abiProbe.status}`, message: abiProbe.error ?? 'ABI 探针失败' });
  }

  const pass = checks.every((c) => c.ok);
  return {
    schema: GATE_SCHEMA,
    evidenceLevel: EVIDENCE_LEVEL,
    pass,
    input: {
      label: inputLabel,
      bytes: bytes.length,
      sha256: sha256Hex(bytes),
    },
    header: {
      magicOk: parsed.header.magicOk,
      version: parsed.header.version,
      versionOk: parsed.header.versionOk,
    },
    imports: {
      count: parsed.imports.length,
      entries: parsed.imports.map((i) => ({ module: i.module, name: i.name, kind: i.kind })),
    },
    memory: {
      count: parsed.memories.length,
      exportedCount: exportedMemories,
      entries: parsed.memories.map((m) => ({
        imported: m.imported === true,
        ...(m.imported ? { module: m.module, name: m.name } : {}),
        minPages: m.min,
        maxPages: m.max,
        shared: m.shared === true,
        memory64: m.memory64 === true,
      })),
    },
    exports: exportCompare,
    structure: {
      sectionOrderErrors: parsed.sectionOrderErrors.map((e) => ({ code: e.code, message: e.message })),
      exportIndexErrors: parsed.exportIndexErrors.map((e) => (e.name === null
        ? {
          name: null, kind: e.kind, index: e.index, typeIndex: e.typeIndex, spaceSize: e.spaceSize,
        }
        : {
          name: e.name, kind: e.kind, index: e.index, spaceSize: e.spaceSize,
        })),
      importTypeIndexErrors: parsed.importTypeIndexErrors.map((e) => ({
        module: e.module, name: e.name, typeIndex: e.typeIndex, spaceSize: e.spaceSize,
      })),
    },
    brTwin: twin,
    abiProbe,
    checks,
    failures,
  };
}

export function formatReport(report) {
  const lines = [
    `[air-core-gate] schema=${report.schema} evidence=${report.evidenceLevel} pass=${report.pass}`,
    `[air-core-gate] input=${report.input.label} bytes=${report.input.bytes} sha256=${report.input.sha256}`,
    `[air-core-gate] header magicOk=${report.header.magicOk} version=${report.header.version}`,
    `[air-core-gate] imports=${report.imports.count} memories=${report.memory.count}`,
    `[air-core-gate] exports expected=${report.exports.expectedCount} actual=${report.exports.actualCount} missing=${report.exports.missing.length} extra=${report.exports.extra.length} kindMismatch=${report.exports.kindMismatches.length} duplicates=${report.exports.duplicates.length}`,
  ];
  for (const ns of Object.keys(report.exports.namespaces)) {
    const v = report.exports.namespaces[ns];
    lines.push(`[air-core-gate] namespace ${ns}: present=${v.present}/${v.expected}`);
  }
  const t = report.brTwin;
  lines.push(
    `[air-core-gate] brTwin mode=${t.mode} status=${t.status} compressedBytes=${t.compressedBytes ?? 'n/a'}B ratio=${t.ratio ?? 'n/a'}`,
  );
  if (report.abiProbe) {
    lines.push(`[air-core-gate] abiProbe status=${report.abiProbe.status} abiVersion=${report.abiProbe.abiVersion ?? 'n/a'} capabilities=${report.abiProbe.capabilities ?? 'n/a'}`);
  }
  for (const f of report.failures) {
    lines.push(`[air-core-gate] FAIL ${f.code}: ${f.message}`);
  }
  return lines.join('\n');
}

export { namespaceOf };
