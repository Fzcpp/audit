// Shared synthetic-wasm fixture builder for the air-core-gate tests.
// Builds minimal but structurally valid wasm binaries by hand so every
// failure mode (bad magic, imports, memory count, missing/extra exports,
// brotli twin corruption, ...) can be produced deterministically without
// a Rust toolchain.

const KIND_CODE = { function: 0, table: 1, memory: 2, global: 3 };

export function uleb(value) {
  if (!Number.isInteger(value) || value < 0) throw new RangeError(`uleb needs a non-negative integer: ${value}`);
  const out = [];
  let v = value;
  do {
    let b = v % 128;
    v = Math.floor(v / 128);
    if (v > 0) b |= 0x80;
    out.push(b);
  } while (v > 0);
  return Buffer.from(out);
}

function nameBytes(s) {
  const body = Buffer.from(s, 'utf8');
  return Buffer.concat([uleb(body.length), body]);
}

function section(id, payload) {
  return Buffer.concat([uleb(id), uleb(payload.length), payload]);
}

function header(magicBytes = [0x00, 0x61, 0x73, 0x6d], version = 1) {
  const versionBuf = Buffer.alloc(4);
  versionBuf.writeUInt32LE(version >>> 0, 0);
  return Buffer.concat([Buffer.from(magicBytes), versionBuf]);
}

// Two types: 0 = () -> (), 1 = () -> i32. Defined-function bodies use
// type 0 unless the caller maps an export to a value-returning body
// (see buildWasm `valueReturningExports`).
export function typeSection() {
  return section(1, Buffer.concat([
    uleb(2),
    Buffer.from([0x60, 0x00, 0x00]),
    Buffer.from([0x60, 0x00, 0x01, 0x7f]),
  ]));
}

export function importSection(entries) {
  const parts = [uleb(entries.length)];
  for (const e of entries) {
    parts.push(nameBytes(e.module), nameBytes(e.name), Buffer.from([KIND_CODE[e.kind]]));
    if (e.kind === 'function') parts.push(uleb(e.typeIndex ?? 0));
    else if (e.kind === 'table') parts.push(Buffer.from([0x70]), Buffer.from([e.limitsFlags ?? 0]), uleb(e.min ?? 0));
    else if (e.kind === 'memory') parts.push(Buffer.from([e.limitsFlags ?? 0]), uleb(e.min ?? 1));
    else if (e.kind === 'global') parts.push(Buffer.from([0x7f, 0x00]));
  }
  return section(2, Buffer.concat(parts));
}

export function functionSection(typeIndices) {
  const list = Array.isArray(typeIndices) ? typeIndices : Array.from({ length: typeIndices }, () => 0);
  if (list.length === 0) return Buffer.alloc(0);
  return section(3, Buffer.concat([uleb(list.length), ...list.map((t) => uleb(t))]));
}

export function tableSection(entries = []) {
  if (entries.length === 0) return Buffer.alloc(0);
  const parts = [uleb(entries.length)];
  for (const e of entries) parts.push(Buffer.from([0x70, e.limitsFlags ?? 0]), uleb(e.min ?? 0));
  return section(4, Buffer.concat(parts));
}

export function memorySection(entries = [{ min: 1 }]) {
  if (entries.length === 0) return Buffer.alloc(0);
  const parts = [uleb(entries.length)];
  for (const e of entries) {
    parts.push(Buffer.from([e.limitsFlags ?? 0]), uleb(e.min ?? 1));
    if ((e.limitsFlags ?? 0) & 1) parts.push(uleb(e.max ?? (e.min ?? 1)));
  }
  return section(5, Buffer.concat(parts));
}

export function globalSection(count = 0) {
  if (count === 0) return Buffer.alloc(0);
  const parts = [uleb(count)];
  for (let i = 0; i < count; i += 1) {
    // i32 immutable const 0
    parts.push(Buffer.from([0x7f, 0x00, 0x41, 0x00, 0x0b]));
  }
  return section(6, Buffer.concat(parts));
}

export function exportSection(entries) {
  const parts = [uleb(entries.length)];
  for (const e of entries) {
    parts.push(nameBytes(e.name), Buffer.from([KIND_CODE[e.kind]]), uleb(e.index ?? 0));
  }
  return section(7, Buffer.concat(parts));
}

// Raw generic section constructor, exported so tests can assemble
// modules out of canonical order (e.g. export before memory) or inject
// sections in legal-but-unusual positions (datacount, custom).
export function rawSection(id, payload) {
  return section(id, payload);
}

export function nameSectionEntry(s) {
  return nameBytes(s);
}

export function headerBytes(magicBytes, version) {
  return header(magicBytes, version);
}

export function datacountSection(count) {
  return section(12, uleb(count));
}

export function customSection(name, payloadBytes = Buffer.alloc(0)) {
  return section(0, Buffer.concat([nameBytes(name), payloadBytes]));
}

export function codeSection(bodies) {
  // bodies: array of instruction-byte arrays (without the body size prefix)
  const parts = [uleb(bodies.length)];
  for (const instr of bodies) {
    const body = Buffer.concat([Buffer.from([0x00]), Buffer.from(instr)]); // 0 locals + instrs
    parts.push(uleb(body.length), body);
  }
  return section(10, Buffer.concat(parts));
}

// Assemble a module. Default shape (when exports carry functions) declares
// enough function bodies of caller-supplied instruction sequences so the
// binary is instantiable by WebAssembly. Functions named in
// `valueReturningExports` get type 1 (() -> i32) so their bodies may leave
// one i32 on the stack (constReturnBody); all other defined functions get
// type 0 (() -> ()) and their bodies must balance to an empty stack.
export function buildWasm({
  magicBytes,
  version,
  imports = [],
  memories = [{ min: 1 }],
  tables = [],
  globals = 0,
  exports = [],
  functionBodies,
  valueReturningExports = [],
  extraSections = [],
  declaredFunctions,
} = {}) {
  const exportedFunctions = exports.filter((e) => e.kind === 'function');
  const importedFunctions = imports.filter((e) => e.kind === 'function').length;
  const totalFunctions = declaredFunctions ?? Math.max(exportedFunctions.length, importedFunctions);
  const bodies = functionBodies ??
    Array.from({ length: Math.max(0, totalFunctions - importedFunctions) }, () => [0x0b]); // end
  const valueReturning = new Set(valueReturningExports);
  // Defined functions in order: every exported function (in export order)
  // that is not satisfied by an import, then any remaining declared slots.
  const definedTypeIndices = [];
  for (const e of exportedFunctions) definedTypeIndices.push(valueReturning.has(e.name) ? 1 : 0);
  while (definedTypeIndices.length < bodies.length) definedTypeIndices.push(0);
  const definedCount = bodies.length;
  // Auto-assign export indexes: function exports without an explicit index
  // point at successive defined functions (after any imported functions);
  // memory/global/table exports default to index 0 (single-entry fixtures).
  let nextFunctionIndex = importedFunctions;
  const resolvedExports = exports.map((e) => {
    if (e.index !== undefined) return e;
    if (e.kind === 'function') return { ...e, index: nextFunctionIndex++ };
    return { ...e, index: 0 };
  });

  const parts = [header(magicBytes, version)];
  if (totalFunctions > 0 || importedFunctions > 0) parts.push(typeSection());
  if (imports.length > 0) parts.push(importSection(imports));
  if (definedCount > 0) parts.push(functionSection(definedTypeIndices.slice(0, definedCount)));
  const t = tableSection(tables);
  if (t.length) parts.push(t);
  const m = memorySection(memories);
  if (m.length) parts.push(m);
  const g = globalSection(globals);
  if (g.length) parts.push(g);
  if (resolvedExports.length > 0) parts.push(exportSection(resolvedExports));
  if (bodies.length > 0) parts.push(codeSection(bodies));
  parts.push(...extraSections);
  return Buffer.concat(parts);
}

// Instruction helpers (valid inside a function body).
export const instr = {
  end: () => [0x0b],
  i32Const: (v) => [0x41, v & 0xff],
  // i32.const n; end   -- for positive small constants only
  constReturn: (v) => [0x41, v & 0xff, 0x0b],
};

// One () -> i32 body returning `value` (0..127 direct; bigger values use
// the multi-byte LEB form via the generic encoder below).
export function constReturnBody(value) {
  return [0x41, ...uleb(value), 0x0b];
}

// Signed-LEB i32.const body: correct for every positive value up to 2^31-1
// (constReturnBody's unsigned uleb encoding turns 0x7e into -2 because bit 6
// is the signed LEB sign bit).
export function signedConstReturnBody(value) {
  let v = value | 0;
  const bytes = [];
  for (;;) {
    const byte = v & 0x7f;
    v >>= 7;
    const done = (v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0);
    bytes.push(done ? byte : byte | 0x80);
    if (done) break;
  }
  return [0x41, ...bytes, 0x0b];
}

// Convenience slice of EXPORTED names for synthetic modules.
export function exportName(entry) {
  return entry.name;
}
