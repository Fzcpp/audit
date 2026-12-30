/**
 * Decoder for the CSP1 selector program emitted by the M392 Rust selector
 * parser (`crates/audit-style-kernel/src/selector_parse.rs`).
 *
 * The decoded value mirrors the JS oracle AST shape of the dialect, so tests
 * can `assert.deepEqual(decoded, oracleAst)` directly:
 *   - style dialect: `{ kind:'list', selectors, specificity, text }`
 *     (each complex/compound/simple has the exact `selector.mjs` keys);
 *   - query dialect: array of complexes (`parseSelectorGroup` result), each an
 *     array of `{ combinator, compound }` parts with the exact `query.mjs`
 *     keys.
 *
 * Format reference: see the `selector_parse.rs` module docs.
 */

const MAGIC = 'CSP1';
const VERSION = 1;
const DIALECT_STYLE = 0;
const DIALECT_QUERY = 1;
const COMBINATOR_CHARS = [' ', '>', '+', '~'];
const QUERY_COMBINATORS = [null, ' ', '>', '+', '~'];
const ATTR_OPS = [null, '=', '~=', '|=', '^=', '$=', '*='];

function unitsToString(units) {
  let out = '';
  for (let i = 0; i < units.length; i += 4096) {
    out += String.fromCharCode(...units.slice(i, i + 4096));
  }
  return out;
}

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.offset = 0;
  }

  ensure(n) {
    if (this.offset + n > this.bytes.length) {
      throw new Error(`CSP1 truncated at ${this.offset} (need ${n} bytes)`);
    }
  }

  u8() {
    this.ensure(1);
    const v = this.bytes[this.offset];
    this.offset += 1;
    return v;
  }

  u32() {
    this.ensure(4);
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }

  f64() {
    this.ensure(8);
    const v = this.view.getFloat64(this.offset, true);
    this.offset += 8;
    return v;
  }

  string() {
    const count = this.u32();
    this.ensure(count * 2);
    const units = new Array(count);
    for (let i = 0; i < count; i += 1) {
      units[i] = this.view.getUint16(this.offset, true);
      this.offset += 2;
    }
    return unitsToString(units);
  }

  optString() {
    const present = this.u8();
    if (present === 0) return null;
    if (present !== 1) throw new Error(`CSP1 bad optional-string tag ${present}`);
    return this.string();
  }

  spec() {
    return [this.u32(), this.u32(), this.u32()];
  }
}

function readStyleComplex(r) {
  const specificity = r.spec();
  const pseudoElement = r.optString();
  const partCount = r.u32();
  const parts = [];
  for (let i = 0; i < partCount; i += 1) parts.push(readStyleCompound(r));
  const combinatorCount = r.u32();
  const combinators = [];
  for (let i = 0; i < combinatorCount; i += 1) {
    const code = r.u8();
    if (code >= COMBINATOR_CHARS.length) throw new Error(`CSP1 bad combinator ${code}`);
    combinators.push(COMBINATOR_CHARS[code]);
  }
  return { kind: 'complex', parts, combinators, specificity, pseudoElement };
}

function readStyleCompound(r) {
  const specificity = r.spec();
  const pseudoElement = r.optString();
  const simpleCount = r.u32();
  const simples = [];
  for (let i = 0; i < simpleCount; i += 1) simples.push(readStyleSimple(r));
  return { kind: 'compound', simples, pseudoElement, specificity };
}

function readStyleComplexList(r) {
  const count = r.u32();
  const out = [];
  for (let i = 0; i < count; i += 1) out.push(readStyleComplex(r));
  return out;
}

function readStyleSimple(r) {
  const kind = r.u8();
  const specificity = r.spec();
  if (kind === 1) return { kind: 'type', name: r.string(), specificity };
  if (kind === 2) return { kind: 'universal', specificity };
  if (kind === 3) return { kind: 'id', name: r.string(), specificity };
  if (kind === 4) return { kind: 'class', name: r.string(), specificity };
  if (kind === 5) {
    const name = r.string();
    const opCode = r.u8();
    if (opCode >= ATTR_OPS.length) throw new Error(`CSP1 bad attr op ${opCode}`);
    const value = r.optString();
    const ci = r.u8();
    if (ci !== 0 && ci !== 1) throw new Error(`CSP1 bad attr ci flag ${ci}`);
    return { kind: 'attr', name, op: ATTR_OPS[opCode], value, caseInsensitive: ci === 1, specificity };
  }
  if (kind === 6) {
    const name = r.string();
    const variant = r.u8();
    if (variant === 0) return { kind: 'pseudo', name, specificity };
    if (variant === 1) {
      const selectors = readStyleComplexList(r);
      return { kind: 'pseudo', name, selectors, specificity };
    }
    if (variant === 2) {
      const count = r.u32();
      const relatives = [];
      for (let i = 0; i < count; i += 1) {
        const anchorCode = r.u8();
        if (anchorCode >= COMBINATOR_CHARS.length) throw new Error(`CSP1 bad has anchor ${anchorCode}`);
        relatives.push({ anchor: COMBINATOR_CHARS[anchorCode], selector: readStyleComplex(r) });
      }
      return {
        kind: 'pseudo',
        name,
        relatives,
        selectors: relatives.map((rel) => rel.selector),
        specificity,
      };
    }
    if (variant === 3) {
      const a = r.f64();
      const b = r.f64();
      const arg = r.string();
      const hasOf = r.u8();
      const out = { kind: 'pseudo', name, a, b, arg, specificity };
      if (hasOf === 1) {
        out.of = readStyleComplexList(r);
      } else if (hasOf !== 0) {
        throw new Error(`CSP1 bad nth of flag ${hasOf}`);
      }
      return out;
    }
    throw new Error(`CSP1 bad style pseudo variant ${variant}`);
  }
  throw new Error(`CSP1 bad style simple kind ${kind}`);
}

function readQueryComplex(r) {
  const partCount = r.u32();
  const parts = [];
  for (let i = 0; i < partCount; i += 1) {
    const combinatorCode = r.u8();
    if (combinatorCode >= QUERY_COMBINATORS.length) throw new Error(`CSP1 bad query combinator ${combinatorCode}`);
    const compound = readQueryCompound(r);
    parts.push({ combinator: QUERY_COMBINATORS[combinatorCode], compound });
  }
  return parts;
}

function readQueryComplexList(r) {
  const count = r.u32();
  const out = [];
  for (let i = 0; i < count; i += 1) out.push(readQueryComplex(r));
  return out;
}

function readQueryCompound(r) {
  const tag = r.optString();
  const id = r.optString();
  const classCount = r.u32();
  const classes = [];
  for (let i = 0; i < classCount; i += 1) classes.push(r.string());
  const attrCount = r.u32();
  const attrs = [];
  for (let i = 0; i < attrCount; i += 1) {
    const name = r.string();
    const opCode = r.u8();
    if (opCode >= ATTR_OPS.length) throw new Error(`CSP1 bad query attr op ${opCode}`);
    const value = r.optString();
    const ci = r.u8();
    if (ci !== 0 && ci !== 1) throw new Error(`CSP1 bad query attr ci flag ${ci}`);
    attrs.push({ name, op: ATTR_OPS[opCode], value, caseInsensitive: ci === 1 });
  }
  const pseudoCount = r.u32();
  const pseudos = [];
  for (let i = 0; i < pseudoCount; i += 1) {
    const name = r.string();
    const variant = r.u8();
    if (variant === 0) {
      pseudos.push({ name });
    } else if (variant === 1) {
      pseudos.push({ name, groups: readQueryComplexList(r) });
    } else if (variant === 2) {
      const count = r.u32();
      const rels = [];
      for (let j = 0; j < count; j += 1) {
        const combinatorCode = r.u8();
        if (combinatorCode === 0 || combinatorCode >= QUERY_COMBINATORS.length) {
          throw new Error(`CSP1 bad query has combinator ${combinatorCode}`);
        }
        rels.push({ combinator: QUERY_COMBINATORS[combinatorCode], parts: readQueryComplex(r) });
      }
      pseudos.push({ name, rels });
    } else if (variant === 3) {
      pseudos.push({ name, arg: r.string() });
    } else if (variant === 4) {
      pseudos.push({ name, a: r.f64(), b: r.f64() });
    } else if (variant === 5) {
      const a = r.f64();
      const b = r.f64();
      pseudos.push({ name, a, b, ofGroups: readQueryComplexList(r) });
    } else {
      throw new Error(`CSP1 bad query pseudo variant ${variant}`);
    }
  }
  const unsupportedByte = r.u8();
  if (unsupportedByte !== 0 && unsupportedByte !== 1) {
    throw new Error(`CSP1 bad unsupported flag ${unsupportedByte}`);
  }
  return { tag, id, classes, attrs, pseudos, unsupported: unsupportedByte === 1 };
}

/**
 * Decode a CSP1 program into its dialect-shaped AST.
 * @param {Uint8Array} bytes
 * @returns {{dialect:'style'|'query', ast:object}}
 */
export function decodeCsp1(bytes) {
  const r = new Reader(bytes);
  const magic = unitsToString([bytes[0], bytes[1], bytes[2], bytes[3]]);
  if (magic !== MAGIC) throw new Error(`CSP1 bad magic ${JSON.stringify(magic)}`);
  r.offset = 4;
  const version = r.u32();
  if (version !== VERSION) throw new Error(`CSP1 bad version ${version}`);
  const dialect = r.u32();
  const flags = r.u32();
  if (flags !== 0) throw new Error(`CSP1 unexpected flags ${flags}`);
  const selectorCount = r.u32();
  let ast;
  if (dialect === DIALECT_STYLE) {
    const text = r.string();
    const specificity = r.spec();
    const selectors = [];
    for (let i = 0; i < selectorCount; i += 1) selectors.push(readStyleComplex(r));
    ast = { kind: 'list', selectors, specificity, text };
  } else if (dialect === DIALECT_QUERY) {
    const selectors = [];
    for (let i = 0; i < selectorCount; i += 1) selectors.push(readQueryComplex(r));
    ast = selectors;
  } else {
    throw new Error(`CSP1 bad dialect ${dialect}`);
  }
  if (r.offset !== bytes.length) {
    throw new Error(`CSP1 trailing bytes: consumed ${r.offset} of ${bytes.length}`);
  }
  return { dialect: dialect === DIALECT_STYLE ? 'style' : 'query', ast };
}
