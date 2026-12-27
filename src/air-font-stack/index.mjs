/**
 * air-font-stack — CSS font-family list resolver, face weight/style matcher and
 * per-code-point fallback chain builder for the AIR1 runtime.
 *
 * Pure JS ESM (browser / mini-game / Node compatible): no host builtin module imports,
 * no host global access, no dynamic code generation and no filesystem or network reads.
 *
 * Capabilities:
 *   - parseFontFamilyList(cssValue): parse a CSS font-family value into ordered family names
 *     (quoted strings, CSS escapes, unquoted multi-word names, whitespace/comma errors).
 *     In resolveChain, only quoted names are literal family names; unquoted names (escaped
 *     or not) resolve generic keywords on the decoded string (CSS Fonts 4 §2.1/§2.1.1).
 *   - resolveGenericFamily(name): map CSS generic family keywords (serif, sans-serif, monospace,
 *     system-ui, ui-*, math, emoji, fangsong) to concrete Windows family names. A host stack can
 *     override this default map per instance via the `genericFamilies` option of createFontStack
 *     (keys trimmed/lowercased, values non-empty family names; the exported map stays frozen).
 *   - matchFontFace(faces, { weight, style }): CSS Fonts 4 face selection rules
 *     (100..1000 weight fallback buckets, nearest weight, style preference order).
 *   - WINDOWS_FONT_CATALOG: frozen mapping from Windows family names to font files with
 *     faceIndex (TTC collection index), weight and style metadata; injectable / replaceable.
 *   - facesFromCatalog(catalog): flatten a catalog mapping into face descriptors.
 *   - createFontStack({ faces, catalog, loadFontBytes, cmapDetector }):
 *       resolveChain(cssFamilyList, { weight, style }) -> ordered face array (one best face per
 *         family in the CSS list, generic families resolved, unknown families skipped, duplicates
 *         of the same face object removed).
 *       hasCodePoint(face, codePoint) -> whether the face covers the code point. Byte access is
 *         resolved lazily from face.bytes or the injected loadFontBytes(face, meta) hook; the cmap
 *         probe defaults to the built-in OpenType/TrueType/TTC cmap reader (formats 0/4/6/12/13)
 *         and can be replaced with cmapDetector(bytes, codePoint, face).
 *       forCodePoint(cssFamilyList, { weight, style }, codePoint) -> first face in the resolved
 *         chain that covers the code point, or null.
 *     hasCodePoint and forCodePoint return synchronously when bytes and detector are synchronous,
 *     and return a Promise when loadFontBytes or cmapDetector is asynchronous; `await` works for
 *     both forms.
 *   - fontHasCodePoint(bytes, codePoint, faceIndex): built-in cmap coverage reader.
 *
 * All invalid inputs throw a FontStackError carrying a stable `code` from FONT_STACK_ERROR;
 * the original failure stays reachable through `cause`.
 */

export const FONT_STACK_ERROR = Object.freeze({
  INVALID_CSS_VALUE: 'AIR_FONT_STACK_INVALID_CSS_VALUE',
  INVALID_OPTIONS: 'AIR_FONT_STACK_INVALID_OPTIONS',
  INVALID_FACES: 'AIR_FONT_STACK_INVALID_FACES',
  INVALID_FACE: 'AIR_FONT_STACK_INVALID_FACE',
  INVALID_CATALOG: 'AIR_FONT_STACK_INVALID_CATALOG',
  INVALID_WEIGHT: 'AIR_FONT_STACK_INVALID_WEIGHT',
  INVALID_STYLE: 'AIR_FONT_STACK_INVALID_STYLE',
  INVALID_CODE_POINT: 'AIR_FONT_STACK_INVALID_CODE_POINT',
  INVALID_FACE_INDEX: 'AIR_FONT_STACK_INVALID_FACE_INDEX',
  INVALID_FONT_BYTES: 'AIR_FONT_STACK_INVALID_FONT_BYTES',
  UNSUPPORTED_CMAP: 'AIR_FONT_STACK_UNSUPPORTED_CMAP',
  CMAP_UNAVAILABLE: 'AIR_FONT_STACK_CMAP_UNAVAILABLE',
  FONT_LOAD_FAILED: 'AIR_FONT_STACK_FONT_LOAD_FAILED',
});

export class FontStackError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'FontStackError';
    this.code = code;
    this.errorCode = code;
    if (details && typeof details === 'object') {
      this.details = details;
      if (details.cause !== undefined) this.cause = details.cause;
    }
  }
}

export function fontStackError(code, message, details = undefined) {
  return new FontStackError(code, message, details);
}

function errorMessage(err) {
  if (err && typeof err.message === 'string') return err.message;
  return String(err);
}

function isPlainObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.prototype.toString.call(value) === '[object Object]';
}

function isThenable(value) {
  return value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function';
}

function isCssWhitespace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function isHexDigit(ch) {
  return (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
}

function isIdentStartChar(ch) {
  return /^[A-Za-z_\u0080-\uFFFF]$/.test(ch);
}

function isIdentChar(ch) {
  return /^[A-Za-z0-9_\u0080-\uFFFF-]$/.test(ch);
}

const WEIGHT_KEYWORDS = Object.freeze({ normal: 400, bold: 700 });

function normalizeWeight(value, code = FONT_STACK_ERROR.INVALID_WEIGHT) {
  if (typeof value === 'string') {
    const keyword = value.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(WEIGHT_KEYWORDS, keyword)) return WEIGHT_KEYWORDS[keyword];
    throw fontStackError(code, `font weight keyword must be "normal" or "bold", got ${JSON.stringify(value)}`, { value });
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || value > 1000) {
    throw fontStackError(code, `font weight must be a number between 1 and 1000, got ${String(value)}`, { value });
  }
  return value;
}

function normalizeStyle(value, code = FONT_STACK_ERROR.INVALID_STYLE) {
  if (typeof value !== 'string') {
    throw fontStackError(code, `font style must be "normal", "italic" or "oblique", got ${typeof value}`, { value });
  }
  const style = value.trim().toLowerCase();
  if (style === 'normal' || style === 'italic' || style === 'oblique') return style;
  throw fontStackError(code, `font style must be "normal", "italic" or "oblique", got ${JSON.stringify(value)}`, { value });
}

function normalizeCodePoint(value) {
  if (typeof value !== 'number'
    || !Number.isInteger(value)
    || value < 0
    || value > 0x10FFFF
    || (value >= 0xD800 && value <= 0xDFFF)) {
    throw fontStackError(
      FONT_STACK_ERROR.INVALID_CODE_POINT,
      `codePoint must be an integer Unicode scalar value in 0..0x10FFFF (surrogates excluded), got ${String(value)}`,
      { value },
    );
  }
  return value;
}

function toFontBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  const tag = Object.prototype.toString.call(value);
  if (value instanceof ArrayBuffer || tag === '[object ArrayBuffer]') return new Uint8Array(value);
  throw fontStackError(
    FONT_STACK_ERROR.INVALID_FONT_BYTES,
    'font bytes must be a Uint8Array, ArrayBuffer or ArrayBufferView',
    { valueType: typeof value },
  );
}

function pickFaceFile(face) {
  if (face.file !== undefined) return face.file;
  if (face.src !== undefined) return face.src;
  if (face.url !== undefined) return face.url;
  return undefined;
}

function describeFace(face) {
  const family = typeof face.family === 'string' && face.family ? face.family : 'unknown';
  const file = pickFaceFile(face);
  return typeof file === 'string' && file ? `${family} (${file})` : family;
}

function readFaceIndex(face, code = FONT_STACK_ERROR.INVALID_FACE) {
  const raw = face.faceIndex === undefined ? 0 : face.faceIndex;
  if (!Number.isInteger(raw) || raw < 0) {
    throw fontStackError(code, `face faceIndex must be a non-negative integer, got ${String(raw)}`, { faceIndex: raw });
  }
  return raw;
}

/* -------------------------------------------------------------------------- */
/* Generic family resolution                                                  */
/* -------------------------------------------------------------------------- */

export const GENERIC_FONT_FAMILIES = Object.freeze({
  serif: 'Times New Roman',
  'sans-serif': 'Arial',
  monospace: 'Consolas',
  cursive: 'Comic Sans MS',
  fantasy: 'Impact',
  'system-ui': 'Segoe UI',
  'ui-serif': 'Times New Roman',
  'ui-sans-serif': 'Segoe UI',
  'ui-monospace': 'Consolas',
  'ui-rounded': 'Segoe UI',
  math: 'Cambria Math',
  emoji: 'Segoe UI Emoji',
  fangsong: 'FangSong',
});

/**
 * Resolve a CSS generic font family keyword to a concrete Windows family name.
 * Matching is case-insensitive and whitespace-trimmed. Returns null for non-generic names.
 * @param {string} name
 * @returns {string|null}
 */
export function resolveGenericFamily(name) {
  if (typeof name !== 'string') {
    throw fontStackError(FONT_STACK_ERROR.INVALID_CSS_VALUE, 'resolveGenericFamily: name must be a string', { valueType: typeof name });
  }
  const key = name.trim().toLowerCase();
  if (!key) return null;
  if (Object.prototype.hasOwnProperty.call(GENERIC_FONT_FAMILIES, key)) return GENERIC_FONT_FAMILIES[key];
  return null;
}

/* -------------------------------------------------------------------------- */
/* CSS font-family list parser                                                */
/* -------------------------------------------------------------------------- */

/**
 * Parse a CSS font-family declaration value into an ordered array of family names.
 *
 * Quoted family names (single or double quotes) keep their inner characters, including spaces
 * and commas; CSS escapes (\26, \ ", \\ and escaped line continuations) are decoded. Unquoted
 * family names are sequences of CSS identifiers separated by whitespace and normalized to a
 * single space. Invalid input (non-string, empty list, empty/trailing/double comma, unterminated
 * or empty string, stray characters, unquoted leading digit or punctuation) throws
 * FontStackError with code AIR_FONT_STACK_INVALID_CSS_VALUE.
 *
 * @param {string} cssValue
 * @returns {string[]}
 */
function parseFontFamilyListInternal(cssValue) {
  const source = cssValue;
  const length = source.length;
  let pos = 0;
  const familyKinds = [];

  function fail(message, position = pos) {
    throw fontStackError(FONT_STACK_ERROR.INVALID_CSS_VALUE, `parseFontFamilyList: ${message}`, { value: source, position });
  }

  function skipWhitespace() {
    while (pos < length && isCssWhitespace(source[pos])) pos += 1;
  }

  function readEscapeAt(escapePos, errorPosition) {
    let p = escapePos + 1;
    if (p >= length) fail('dangling backslash escape', errorPosition);
    const next = source[p];
    if (isHexDigit(next)) {
      let hex = '';
      let count = 0;
      while (p < length && count < 6 && isHexDigit(source[p])) {
        hex += source[p];
        p += 1;
        count += 1;
      }
      if (p < length && isCssWhitespace(source[p])) {
        if (source[p] === '\r' && source[p + 1] === '\n') p += 2;
        else p += 1;
      }
      let code = parseInt(hex, 16);
      if (code === 0 || code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF)) code = 0xFFFD;
      return { value: String.fromCodePoint(code), next: p };
    }
    if (next === '\n' || next === '\r' || next === '\f') fail('escaped newline is not allowed', errorPosition);
    return { value: next, next: p + 1 };
  }

  function parseQuotedFamily(quote) {
    familyKinds.push('quoted');
    const start = pos;
    pos += 1;
    let out = '';
    let closed = false;
    while (pos < length) {
      const ch = source[pos];
      if (ch === quote) {
        closed = true;
        pos += 1;
        break;
      }
      if (ch === '\\') {
        const following = source[pos + 1];
        if (following === '\n' || following === '\r' || following === '\f') {
          pos += 2;
          if (following === '\r' && source[pos] === '\n') pos += 1;
          continue;
        }
        const escape = readEscapeAt(pos, start);
        out += escape.value;
        pos = escape.next;
        continue;
      }
      if (ch === '\n' || ch === '\r' || ch === '\f') fail('unterminated quoted font family name', start);
      out += ch;
      pos += 1;
    }
    if (!closed) fail('unterminated quoted font family name', start);
    if (out.length === 0) fail('empty quoted font family name', start);
    return out;
  }

  function scanUnquotedToken() {
    const tokenStart = pos;
    let out = '';
    let state = 'start';
    while (pos < length) {
      const ch = source[pos];
      if (isCssWhitespace(ch) || ch === ',') break;
      if (ch === '\\') {
        const escape = readEscapeAt(pos, tokenStart);
        out += escape.value;
        pos = escape.next;
        state = 'body';
        continue;
      }
      if (ch === '"' || ch === "'") fail('unexpected quote in unquoted font family name', pos);
      if (state === 'start') {
        if (ch === '-') {
          out += ch;
          pos += 1;
          state = 'afterDash';
          continue;
        }
        if (!isIdentStartChar(ch)) fail('invalid unquoted font family name', pos);
        out += ch;
        pos += 1;
        state = 'body';
        continue;
      }
      if (state === 'afterDash') {
        if (ch === '-') {
          out += ch;
          pos += 1;
          state = 'body';
          continue;
        }
        if (!isIdentStartChar(ch)) fail('invalid unquoted font family name', pos);
        out += ch;
        pos += 1;
        state = 'body';
        continue;
      }
      if (!isIdentChar(ch)) fail(`unexpected character '${ch}' in unquoted font family name`, pos);
      out += ch;
      pos += 1;
    }
    if (state !== 'body') fail('invalid unquoted font family name', tokenStart);
    return out;
  }

  function parseUnquotedFamily() {
    const familyStart = pos;
    const parts = [];
    while (pos < length && source[pos] !== ',') {
      while (pos < length && isCssWhitespace(source[pos])) pos += 1;
      if (pos >= length || source[pos] === ',') break;
      parts.push(scanUnquotedToken());
    }
    if (parts.length === 0) fail('empty font family name', familyStart);
    familyKinds.push('unquoted');
    return parts.join(' ');
  }

  function parseFamily() {
    const ch = source[pos];
    if (ch === '"' || ch === "'") return parseQuotedFamily(ch);
    return parseUnquotedFamily();
  }

  const families = [];
  skipWhitespace();
  if (pos >= length) fail('font-family list must not be empty', 0);
  while (pos < length) {
    families.push(parseFamily());
    skipWhitespace();
    if (pos >= length) break;
    if (source[pos] !== ',') fail(`unexpected character '${source[pos]}' after font family name`, pos);
    pos += 1;
    skipWhitespace();
    if (pos >= length) fail('trailing comma in font-family list', pos);
  }
  return { families, familyKinds };
}

export function parseFontFamilyList(cssValue) {
  if (typeof cssValue !== 'string') {
    throw fontStackError(FONT_STACK_ERROR.INVALID_CSS_VALUE, 'parseFontFamilyList: cssValue must be a string', { valueType: typeof cssValue });
  }
  return parseFontFamilyListInternal(cssValue).families;
}

/* -------------------------------------------------------------------------- */
/* Built-in Windows font catalog                                              */
/* -------------------------------------------------------------------------- */

function catalogFace(family, file, faceIndex, weight, style = 'normal') {
  return Object.freeze({ family, file, faceIndex, weight, style });
}

/**
 * Frozen Windows system font catalog: family name -> ordered faces with font file, TTC faceIndex,
 * weight and style. Injected / replaced catalogs use the same shape (a family may map to a single
 * face object or an array of face objects; entries may carry `file` or `src`, optional `bytes`).
 * The module never reads these files from disk: browsers pass `loadFontBytes(face, meta)` to fetch
 * bytes from a static route, and tests may inject a custom catalog.
 */
export const WINDOWS_FONT_CATALOG = Object.freeze({
  Arial: Object.freeze([
    catalogFace('Arial', 'arial.ttf', 0, 400),
    catalogFace('Arial', 'arialbd.ttf', 0, 700),
  ]),
  Bahnschrift: Object.freeze([
    catalogFace('Bahnschrift', 'bahnschrift.ttf', 0, 400),
  ]),
  'Cambria Math': Object.freeze([
    catalogFace('Cambria Math', 'cambria.ttc', 1, 400),
  ]),
  'Cascadia Code': Object.freeze([
    catalogFace('Cascadia Code', 'CascadiaCode.ttf', 0, 400),
  ]),
  'Cascadia Mono': Object.freeze([
    catalogFace('Cascadia Mono', 'CascadiaMono.ttf', 0, 400),
  ]),
  'Comic Sans MS': Object.freeze([
    catalogFace('Comic Sans MS', 'comic.ttf', 0, 400),
    catalogFace('Comic Sans MS', 'comicbd.ttf', 0, 700),
  ]),
  Consolas: Object.freeze([
    catalogFace('Consolas', 'consola.ttf', 0, 400),
    catalogFace('Consolas', 'consolab.ttf', 0, 700),
  ]),
  FangSong: Object.freeze([
    catalogFace('FangSong', 'simfang.ttf', 0, 400),
  ]),
  Impact: Object.freeze([
    catalogFace('Impact', 'impact.ttf', 0, 400),
  ]),
  'Microsoft YaHei': Object.freeze([
    catalogFace('Microsoft YaHei', 'msyh.ttc', 0, 400),
    catalogFace('Microsoft YaHei', 'msyhbd.ttc', 0, 700),
  ]),
  'Microsoft YaHei Bold': Object.freeze([
    catalogFace('Microsoft YaHei Bold', 'msyhbd.ttc', 0, 700),
  ]),
  'Microsoft YaHei UI': Object.freeze([
    catalogFace('Microsoft YaHei UI', 'msyh.ttc', 1, 400),
    catalogFace('Microsoft YaHei UI', 'msyhbd.ttc', 1, 700),
  ]),
  NSimSun: Object.freeze([
    catalogFace('NSimSun', 'simsun.ttc', 1, 400),
  ]),
  'Segoe UI': Object.freeze([
    catalogFace('Segoe UI', 'segoeui.ttf', 0, 400),
    catalogFace('Segoe UI', 'seguisb.ttf', 0, 600),
    catalogFace('Segoe UI', 'segoeuib.ttf', 0, 700),
  ]),
  'Segoe UI Emoji': Object.freeze([
    catalogFace('Segoe UI Emoji', 'seguiemj.ttf', 0, 400),
  ]),
  'Segoe UI Semibold': Object.freeze([
    catalogFace('Segoe UI Semibold', 'seguisb.ttf', 0, 600),
  ]),
  'Segoe UI Symbol': Object.freeze([
    catalogFace('Segoe UI Symbol', 'seguisym.ttf', 0, 400),
  ]),
  SimHei: Object.freeze([
    catalogFace('SimHei', 'simhei.ttf', 0, 400),
  ]),
  SimSun: Object.freeze([
    catalogFace('SimSun', 'simsun.ttc', 0, 400),
  ]),
  'Times New Roman': Object.freeze([
    catalogFace('Times New Roman', 'times.ttf', 0, 400),
    catalogFace('Times New Roman', 'timesbd.ttf', 0, 700),
  ]),
});

function catalogFaceDescriptor(family, entry, index, catalogLabel) {
  const where = `${catalogLabel}["${family}"][${index}]`;
  if (!isPlainObject(entry)) {
    throw fontStackError(FONT_STACK_ERROR.INVALID_CATALOG, `${where} must be a face object`);
  }
  const fileRaw = pickFaceFile(entry);
  let file = null;
  if (fileRaw !== undefined && fileRaw !== null) {
    if (typeof fileRaw !== 'string' || fileRaw.trim() === '') {
      throw fontStackError(FONT_STACK_ERROR.INVALID_CATALOG, `${where} file must be a non-empty string`, { family, file: fileRaw });
    }
    file = fileRaw;
  }
  let hasBytes = false;
  if (entry.bytes !== undefined && entry.bytes !== null) {
    try {
      toFontBytes(entry.bytes);
    } catch (err) {
      throw fontStackError(
        FONT_STACK_ERROR.INVALID_CATALOG,
        `${where} bytes must be a Uint8Array, ArrayBuffer or ArrayBufferView`,
        { cause: err, family },
      );
    }
    hasBytes = true;
  }
  if (file === null && !hasBytes) {
    throw fontStackError(FONT_STACK_ERROR.INVALID_CATALOG, `${where} must define a font file or bytes`, { family });
  }
  let faceIndex;
  try {
    faceIndex = readFaceIndex(entry, FONT_STACK_ERROR.INVALID_CATALOG);
  } catch (err) {
    err.message = `${where}: ${err.message}`;
    throw err;
  }
  let weight;
  try {
    weight = entry.weight === undefined ? 400 : normalizeWeight(entry.weight, FONT_STACK_ERROR.INVALID_CATALOG);
  } catch (err) {
    err.message = `${where}: ${err.message}`;
    throw err;
  }
  let style;
  try {
    style = entry.style === undefined ? 'normal' : normalizeStyle(entry.style, FONT_STACK_ERROR.INVALID_CATALOG);
  } catch (err) {
    err.message = `${where}: ${err.message}`;
    throw err;
  }
  const descriptor = { family, file, faceIndex, weight, style };
  if (hasBytes) descriptor.bytes = entry.bytes;
  return Object.freeze(descriptor);
}

/**
 * Flatten a catalog mapping into frozen face descriptors with canonical `family`, `file`,
 * `faceIndex`, `weight` and `style` fields. Throws FontStackError INVALID_CATALOG for malformed
 * mappings, faces, weights, styles, faceIndex values or files.
 * @param {object} [catalog]
 * @returns {Array<object>}
 */
export function facesFromCatalog(catalog = WINDOWS_FONT_CATALOG) {
  if (!isPlainObject(catalog)) {
    throw fontStackError(FONT_STACK_ERROR.INVALID_CATALOG, 'facesFromCatalog: catalog must be a plain object mapping family names to faces');
  }
  const faces = [];
  for (const rawFamily of Object.keys(catalog)) {
    if (typeof rawFamily !== 'string' || rawFamily.trim() === '') {
      throw fontStackError(FONT_STACK_ERROR.INVALID_CATALOG, 'facesFromCatalog: catalog family names must be non-empty strings', { family: rawFamily });
    }
    const family = rawFamily.trim();
    const entry = catalog[rawFamily];
    let list;
    if (Array.isArray(entry)) list = entry;
    else if (isPlainObject(entry)) list = [entry];
    else {
      throw fontStackError(
        FONT_STACK_ERROR.INVALID_CATALOG,
        `facesFromCatalog: catalog["${rawFamily}"] must be a face object or an array of face objects`,
        { family: rawFamily },
      );
    }
    for (let i = 0; i < list.length; i += 1) {
      faces.push(catalogFaceDescriptor(family, list[i], i, 'catalog'));
    }
  }
  return faces;
}

/* -------------------------------------------------------------------------- */
/* Font face weight / style matching                                          */
/* -------------------------------------------------------------------------- */

const STYLE_FALLBACK_ORDER = Object.freeze({
  normal: Object.freeze(['normal', 'oblique', 'italic']),
  italic: Object.freeze(['italic', 'oblique', 'normal']),
  oblique: Object.freeze(['oblique', 'italic', 'normal']),
});

function weightPreferenceRank(weight, target) {
  if (target >= 400 && target <= 500) {
    if (weight >= target && weight <= 500) return [0, weight];
    if (weight < target) return [1, -weight];
    return [2, weight];
  }
  if (target < 400) {
    if (weight <= target) return [0, -weight];
    return [1, weight];
  }
  if (weight >= target) return [0, weight];
  return [1, -weight];
}

function compareRank(a, b) {
  if (a[0] !== b[0]) return a[0] - b[0];
  return a[1] - b[1];
}

function faceWeightValue(face, code) {
  const raw = face.weight !== undefined ? face.weight : face.fontWeight;
  return raw === undefined ? 400 : normalizeWeight(raw, code);
}

function faceStyleValue(face, code) {
  const raw = face.style !== undefined ? face.style : face.fontStyle;
  return raw === undefined ? 'normal' : normalizeStyle(raw, code);
}

/**
 * Pick the best matching face for a requested weight and style using CSS Fonts 4 rules:
 *   - style groups are tried in preference order (exact style first, then the remaining styles);
 *   - weight 400..500 inclusive: weights in [target, 500] ascending, then below target descending,
 *     then above 500 ascending;
 *   - weight below 400: weights <= target descending, then above target ascending;
 *   - weight above 500: weights >= target ascending, then below target descending.
 * Weights are 1..1000 numeric values (the `normal` and `bold` keywords map to 400 and 700);
 * styles are `normal`, `italic` or `oblique`. Ties keep the first face in input order.
 * Returns the matching face object (input identity preserved) or null for an empty face list.
 *
 * @param {Array<object>} faces
 * @param {{ weight?: number|string, style?: string }} [options]
 * @returns {object|null}
 */
export function matchFontFace(faces, options = {}) {
  if (!Array.isArray(faces)) {
    throw fontStackError(FONT_STACK_ERROR.INVALID_FACES, 'matchFontFace: faces must be an array');
  }
  const opts = options === undefined ? {} : options;
  if (!isPlainObject(opts)) {
    throw fontStackError(FONT_STACK_ERROR.INVALID_OPTIONS, 'matchFontFace: options must be a plain object');
  }
  const targetWeight = opts.weight === undefined ? 400 : normalizeWeight(opts.weight);
  const targetStyle = opts.style === undefined ? 'normal' : normalizeStyle(opts.style);
  if (faces.length === 0) return null;

  const candidates = faces.map((face, index) => {
    if (!isPlainObject(face)) {
      throw fontStackError(FONT_STACK_ERROR.INVALID_FACE, `matchFontFace: face[${index}] must be a face object`, { index });
    }
    return {
      face,
      weight: faceWeightValue(face, FONT_STACK_ERROR.INVALID_FACE),
      style: faceStyleValue(face, FONT_STACK_ERROR.INVALID_FACE),
    };
  });

  let group = null;
  for (const style of STYLE_FALLBACK_ORDER[targetStyle]) {
    const matchingStyle = candidates.filter((candidate) => candidate.style === style);
    if (matchingStyle.length > 0) {
      group = matchingStyle;
      break;
    }
  }
  if (!group) return null;

  let best = null;
  let bestRank = null;
  for (const candidate of group) {
    const rank = weightPreferenceRank(candidate.weight, targetWeight);
    if (bestRank === null || compareRank(rank, bestRank) < 0) {
      best = candidate;
      bestRank = rank;
    }
  }
  return best ? best.face : null;
}

/* -------------------------------------------------------------------------- */
/* Built-in OpenType / TrueType / TTC cmap coverage reader                    */
/* -------------------------------------------------------------------------- */

function requireRange(view, offset, size, what) {
  if (!Number.isInteger(offset) || !Number.isInteger(size) || offset < 0 || size < 0 || offset + size > view.byteLength) {
    throw fontStackError(FONT_STACK_ERROR.INVALID_FONT_BYTES, `malformed font bytes: truncated ${what}`, { offset, size });
  }
}

function readU16(view, offset, what) {
  requireRange(view, offset, 2, what);
  return view.getUint16(offset, false);
}

function readI16(view, offset, what) {
  requireRange(view, offset, 2, what);
  return view.getInt16(offset, false);
}

function readU32(view, offset, what) {
  requireRange(view, offset, 4, what);
  return view.getUint32(offset, false);
}

function readU8(view, offset, what) {
  requireRange(view, offset, 1, what);
  return view.getUint8(offset);
}

function cmapSubtableScore(platform, encoding, format) {
  let score;
  if (format === 12) score = 100;
  else if (format === 4) score = 80;
  else if (format === 13) score = 70;
  else if (format === 6) score = 50;
  else if (format === 0) score = 40;
  else return -1;
  if (platform === 3 && (encoding === 10 || encoding === 1)) score += 20;
  else if (platform === 0) score += 10;
  else if (platform === 3) score += 5;
  else if (platform === 1) score -= 10;
  else score -= 20;
  return score;
}

function cmapFormat0HasCodePoint(view, offset, cp) {
  if (cp > 0xFF) return false;
  requireRange(view, offset, 6 + 256, 'cmap format 0');
  return readU8(view, offset + 6 + cp, 'cmap format 0') !== 0;
}

function cmapFormat6HasCodePoint(view, offset, cp) {
  requireRange(view, offset, 10, 'cmap format 6 header');
  const firstCode = readU16(view, offset + 6, 'cmap format 6 header');
  const entryCount = readU16(view, offset + 8, 'cmap format 6 header');
  if (cp < firstCode || cp >= firstCode + entryCount) return false;
  requireRange(view, offset + 10, entryCount * 2, 'cmap format 6 glyphIdArray');
  return readU16(view, offset + 10 + (cp - firstCode) * 2, 'cmap format 6 glyphIdArray') !== 0;
}

function cmapFormat4HasCodePoint(view, offset, cp) {
  if (cp > 0xFFFF) return false;
  const segCountX2 = readU16(view, offset + 6, 'cmap format 4 header');
  if (segCountX2 === 0 || segCountX2 % 2 !== 0) {
    throw fontStackError(FONT_STACK_ERROR.INVALID_FONT_BYTES, 'malformed font bytes: invalid cmap format 4 segCountX2');
  }
  const segCount = segCountX2 / 2;
  const endBase = offset + 14;
  const startBase = offset + 16 + segCount * 2;
  const deltaBase = offset + 16 + segCount * 4;
  const rangeBase = offset + 16 + segCount * 6;
  requireRange(view, endBase, segCount * 8 + 2, 'cmap format 4 segments');

  let lo = 0;
  let hi = segCount - 1;
  let segment = -1;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const endCode = readU16(view, endBase + mid * 2, 'cmap format 4 endCodes');
    if (endCode >= cp) {
      segment = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (segment < 0) return false;
  const startCode = readU16(view, startBase + segment * 2, 'cmap format 4 startCodes');
  if (cp < startCode) return false;
  const idDelta = readI16(view, deltaBase + segment * 2, 'cmap format 4 idDeltas');
  const rangeOffset = readU16(view, rangeBase + segment * 2, 'cmap format 4 idRangeOffsets');
  if (rangeOffset === 0) {
    return ((cp + idDelta) & 0xFFFF) !== 0;
  }
  const glyphAddress = rangeBase + segment * 2 + rangeOffset + (cp - startCode) * 2;
  const rawGlyph = readU16(view, glyphAddress, 'cmap format 4 glyphIdArray');
  if (rawGlyph === 0) return false;
  return ((rawGlyph + idDelta) & 0xFFFF) !== 0;
}

function cmapFormat12or13HasCodePoint(view, offset, cp, format) {
  requireRange(view, offset, 16, `cmap format ${format} header`);
  const numGroups = readU32(view, offset + 12, `cmap format ${format} header`);
  requireRange(view, offset + 16, numGroups * 12, `cmap format ${format} groups`);

  let lo = 0;
  let hi = numGroups - 1;
  let groupOffset = -1;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const group = offset + 16 + mid * 12;
    const startChar = readU32(view, group, `cmap format ${format} group`);
    const endChar = readU32(view, group + 4, `cmap format ${format} group`);
    if (cp < startChar) hi = mid - 1;
    else if (cp > endChar) lo = mid + 1;
    else {
      groupOffset = group;
      break;
    }
  }
  if (groupOffset < 0) return false;
  const startChar = readU32(view, groupOffset, `cmap format ${format} group`);
  const startGlyph = readU32(view, groupOffset + 8, `cmap format ${format} group`);
  if (format === 13) return startGlyph !== 0;
  return startGlyph + (cp - startChar) !== 0;
}

/**
 * Read whether an OpenType/TrueType font (or TTC collection face selected by faceIndex) maps a
 * Unicode scalar code point to a non-zero glyph through its cmap table. Supports cmap subtable
 * formats 0, 4, 6, 12 and 13, preferring full Unicode (format 12) subtables. Malformed or
 * truncated bytes throw FontStackError INVALID_FONT_BYTES; a font with no supported cmap
 * encoding throws UNSUPPORTED_CMAP; an out-of-range faceIndex throws INVALID_FACE_INDEX.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} bytes
 * @param {number} codePoint
 * @param {number} [faceIndex]
 * @returns {boolean}
 */
export function fontHasCodePoint(bytes, codePoint, faceIndex = 0) {
  const fontBytes = toFontBytes(bytes);
  const cp = normalizeCodePoint(codePoint);
  if (!Number.isInteger(faceIndex) || faceIndex < 0) {
    throw fontStackError(FONT_STACK_ERROR.INVALID_FACE_INDEX, `faceIndex must be a non-negative integer, got ${String(faceIndex)}`, { faceIndex });
  }
  if (fontBytes.byteLength < 12) {
    throw fontStackError(FONT_STACK_ERROR.INVALID_FONT_BYTES, 'malformed font bytes: font header is truncated');
  }
  const view = new DataView(fontBytes.buffer, fontBytes.byteOffset, fontBytes.byteLength);

  let sfntOffset = 0;
  const magic = readU32(view, 0, 'font header');
  if (magic === 0x74746366) {
    const numFonts = readU32(view, 8, 'font collection header');
    if (numFonts === 0) {
      throw fontStackError(FONT_STACK_ERROR.INVALID_FONT_BYTES, 'malformed font bytes: empty font collection');
    }
    if (faceIndex >= numFonts) {
      throw fontStackError(
        FONT_STACK_ERROR.INVALID_FACE_INDEX,
        `faceIndex ${faceIndex} is out of range for a ${numFonts}-face font collection`,
        { faceIndex, numFonts },
      );
    }
    requireRange(view, 12, numFonts * 4, 'font collection offset table');
    sfntOffset = readU32(view, 12 + faceIndex * 4, 'font collection offset table');
  } else if (faceIndex !== 0) {
    throw fontStackError(
      FONT_STACK_ERROR.INVALID_FACE_INDEX,
      `faceIndex ${faceIndex} is out of range for a single-face font`,
      { faceIndex },
    );
  }

  const sfntVersion = readU32(view, sfntOffset, 'sfnt header');
  if (sfntVersion !== 0x00010000
    && sfntVersion !== 0x4F54544F
    && sfntVersion !== 0x74727565
    && sfntVersion !== 0x74797031) {
    throw fontStackError(FONT_STACK_ERROR.INVALID_FONT_BYTES, 'malformed font bytes: not an OpenType/TrueType font', { sfntVersion });
  }
  const numTables = readU16(view, sfntOffset + 4, 'sfnt header');
  requireRange(view, sfntOffset + 12, numTables * 16, 'sfnt table directory');
  let cmapOffset = -1;
  for (let i = 0; i < numTables; i += 1) {
    const record = sfntOffset + 12 + i * 16;
    const tag = readU32(view, record, 'sfnt table record');
    if (tag === 0x636D6170) {
      cmapOffset = readU32(view, record + 8, 'cmap table record');
      break;
    }
  }
  if (cmapOffset < 0) {
    throw fontStackError(FONT_STACK_ERROR.INVALID_FONT_BYTES, 'malformed font bytes: font has no cmap table');
  }
  requireRange(view, cmapOffset, 4, 'cmap header');
  const cmapTableCount = readU16(view, cmapOffset + 2, 'cmap header');
  requireRange(view, cmapOffset + 4, cmapTableCount * 8, 'cmap encoding records');

  let best = null;
  for (let i = 0; i < cmapTableCount; i += 1) {
    const record = cmapOffset + 4 + i * 8;
    const platform = readU16(view, record, 'cmap encoding record');
    const encoding = readU16(view, record + 2, 'cmap encoding record');
    const subtableOffset = readU32(view, record + 4, 'cmap encoding record');
    const subtable = cmapOffset + subtableOffset;
    requireRange(view, subtable, 4, 'cmap subtable header');
    const format = readU16(view, subtable, 'cmap subtable header');
    const score = cmapSubtableScore(platform, encoding, format);
    if (score > 0 && (best === null || score > best.score)) {
      best = { format, platform, encoding, offset: subtable, score };
    }
  }
  if (!best) {
    throw fontStackError(
      FONT_STACK_ERROR.UNSUPPORTED_CMAP,
      'font cmap has no supported Unicode subtable (formats 0, 4, 6, 12 or 13)',
    );
  }
  switch (best.format) {
    case 0: return cmapFormat0HasCodePoint(view, best.offset, cp);
    case 4: return cmapFormat4HasCodePoint(view, best.offset, cp);
    case 6: return cmapFormat6HasCodePoint(view, best.offset, cp);
    case 12:
    case 13: return cmapFormat12or13HasCodePoint(view, best.offset, cp, best.format);
    default:
      throw fontStackError(FONT_STACK_ERROR.UNSUPPORTED_CMAP, `unsupported cmap subtable format ${best.format}`);
  }
}

/* -------------------------------------------------------------------------- */
/* Font stack                                                                 */
/* -------------------------------------------------------------------------- */

function validateExplicitFace(face, index) {
  if (!isPlainObject(face)) {
    throw fontStackError(FONT_STACK_ERROR.INVALID_FACE, `createFontStack: faces[${index}] must be a face object`, { index });
  }
  if (typeof face.family !== 'string' || face.family.trim() === '') {
    throw fontStackError(FONT_STACK_ERROR.INVALID_FACE, `createFontStack: faces[${index}] must define a non-empty family string`, { index });
  }
  const rawWeight = face.weight !== undefined ? face.weight : face.fontWeight;
  if (rawWeight !== undefined) normalizeWeight(rawWeight, FONT_STACK_ERROR.INVALID_FACE);
  const rawStyle = face.style !== undefined ? face.style : face.fontStyle;
  if (rawStyle !== undefined) normalizeStyle(rawStyle, FONT_STACK_ERROR.INVALID_FACE);
  readFaceIndex(face, FONT_STACK_ERROR.INVALID_FACE);
  const file = pickFaceFile(face);
  if (file !== undefined && file !== null && (typeof file !== 'string' || file.trim() === '')) {
    throw fontStackError(FONT_STACK_ERROR.INVALID_FACE, `createFontStack: faces[${index}] file must be a non-empty string`, { index });
  }
  return face;
}

/**
 * Create a font stack resolver over an explicit face list or a catalog mapping.
 *
 * @param {object} [options]
 * @param {Array<object>} [options.faces] explicit faces (authoritative when provided; each needs
 *   `family`, optional `weight`, `style`, `file`/`src`/`url`, `faceIndex`, `bytes`)
 * @param {object} [options.catalog] family -> face(s) mapping; defaults to WINDOWS_FONT_CATALOG;
 *   used to derive faces when `options.faces` is omitted
 * @param {object} [options.genericFamilies] generic keyword -> concrete family name overrides;
 *   merged over GENERIC_FONT_FAMILIES for this stack only (keys trimmed/lowercased, values must
 *   be non-empty strings). Hosts use this to map system-ui or vendor names without touching the
 *   frozen default map; quoted string names stay literal regardless of the map.
 * @param {function} [options.loadFontBytes] (face, meta) -> binary bytes or Promise of bytes;
 *   called lazily at most once per face object for successful loads
 * @param {function} [options.cmapDetector] (bytes, codePoint, face) -> boolean or Promise<boolean>;
 *   overrides the built-in cmap reader
 * @returns {{ faces: ReadonlyArray<object>, resolveChain: function, hasCodePoint: function, forCodePoint: function }}
 */
export function createFontStack(options = {}) {
  if (!isPlainObject(options)) {
    throw fontStackError(FONT_STACK_ERROR.INVALID_OPTIONS, 'createFontStack: options must be a plain object');
  }
  if (options.loadFontBytes !== undefined && typeof options.loadFontBytes !== 'function') {
    throw fontStackError(FONT_STACK_ERROR.INVALID_OPTIONS, 'createFontStack: loadFontBytes must be a function');
  }
  if (options.cmapDetector !== undefined && typeof options.cmapDetector !== 'function') {
    throw fontStackError(FONT_STACK_ERROR.INVALID_OPTIONS, 'createFontStack: cmapDetector must be a function');
  }
  const loadFontBytes = options.loadFontBytes === undefined ? null : options.loadFontBytes;
  const cmapDetector = options.cmapDetector === undefined ? null : options.cmapDetector;

  const genericMap = new Map(Object.entries(GENERIC_FONT_FAMILIES));
  if (options.genericFamilies !== undefined) {
    if (!isPlainObject(options.genericFamilies)) {
      throw fontStackError(FONT_STACK_ERROR.INVALID_OPTIONS, 'createFontStack: genericFamilies must be a plain object mapping generic keywords to family names');
    }
    for (const [rawKey, rawValue] of Object.entries(options.genericFamilies)) {
      const key = rawKey.trim().toLowerCase();
      if (!key) {
        throw fontStackError(FONT_STACK_ERROR.INVALID_OPTIONS, 'createFontStack: genericFamilies keys must be non-empty strings', { key: rawKey });
      }
      if (typeof rawValue !== 'string' || rawValue.trim() === '') {
        throw fontStackError(FONT_STACK_ERROR.INVALID_OPTIONS, `createFontStack: genericFamilies["${rawKey}"] must be a non-empty family name string`, { key: rawKey, value: rawValue });
      }
      genericMap.set(key, rawValue.trim());
    }
  }

  let catalog = null;
  if (options.catalog !== undefined) {
    if (!isPlainObject(options.catalog)) {
      throw fontStackError(FONT_STACK_ERROR.INVALID_CATALOG, 'createFontStack: catalog must be a plain object mapping family names to faces');
    }
    catalog = options.catalog;
  }

  let pool;
  if (options.faces !== undefined && options.faces !== null) {
    if (!Array.isArray(options.faces)) {
      throw fontStackError(FONT_STACK_ERROR.INVALID_FACES, 'createFontStack: faces must be an array');
    }
    if (catalog !== null) facesFromCatalog(catalog);
    pool = options.faces.map((face, index) => validateExplicitFace(face, index));
  } else {
    pool = facesFromCatalog(catalog === null ? WINDOWS_FONT_CATALOG : catalog);
  }

  const facesByFamily = new Map();
  for (const face of pool) {
    const key = face.family.trim().toLowerCase();
    let list = facesByFamily.get(key);
    if (!list) {
      list = [];
      facesByFamily.set(key, list);
    }
    list.push(face);
  }

  const bytesCache = new Map();

  function resolveFaceBytes(face) {
    if (face.bytes !== undefined && face.bytes !== null) {
      return toFontBytes(face.bytes);
    }
    if (bytesCache.has(face)) return bytesCache.get(face);
    if (!loadFontBytes) {
      throw fontStackError(
        FONT_STACK_ERROR.CMAP_UNAVAILABLE,
        `no font bytes available for face ${describeFace(face)}: provide face.bytes or loadFontBytes`,
        { family: typeof face.family === 'string' ? face.family : null, file: pickFaceFile(face) ?? null },
      );
    }
    const meta = {
      family: typeof face.family === 'string' ? face.family : '',
      file: pickFaceFile(face) ?? null,
      faceIndex: readFaceIndex(face, FONT_STACK_ERROR.INVALID_FACE),
    };
    let raw;
    try {
      raw = loadFontBytes(face, meta);
    } catch (err) {
      throw fontStackError(
        FONT_STACK_ERROR.FONT_LOAD_FAILED,
        `loadFontBytes failed for ${describeFace(face)}: ${errorMessage(err)}`,
        { cause: err, family: meta.family, file: meta.file },
      );
    }
    if (isThenable(raw)) {
      const pending = Promise.resolve(raw).then(
        (resolved) => {
          try {
            const bytes = toFontBytes(resolved);
            bytesCache.set(face, bytes);
            return bytes;
          } catch (err) {
            bytesCache.delete(face);
            throw err;
          }
        },
        (err) => {
          bytesCache.delete(face);
          throw fontStackError(
            FONT_STACK_ERROR.FONT_LOAD_FAILED,
            `loadFontBytes failed for ${describeFace(face)}: ${errorMessage(err)}`,
            { cause: err, family: meta.family, file: meta.file },
          );
        },
      );
      bytesCache.set(face, pending);
      return pending;
    }
    const bytes = toFontBytes(raw);
    bytesCache.set(face, bytes);
    return bytes;
  }

  function runDetector(bytes, cp, face) {
    const result = cmapDetector
      ? cmapDetector(bytes, cp, face)
      : fontHasCodePoint(bytes, cp, readFaceIndex(face, FONT_STACK_ERROR.INVALID_FACE));
    if (isThenable(result)) return Promise.resolve(result).then((value) => Boolean(value));
    return Boolean(result);
  }

  function lookupCoverage(face, cp) {
    const bytesResult = resolveFaceBytes(face);
    if (isThenable(bytesResult)) {
      return bytesResult.then((bytes) => runDetector(bytes, cp, face));
    }
    return runDetector(bytesResult, cp, face);
  }

  function resolveNames(cssFamilyList) {
    if (typeof cssFamilyList === 'string') {
      const parsed = parseFontFamilyListInternal(cssFamilyList);
      return parsed.families.map((name, index) => ({
        name,
        generic: parsed.familyKinds[index] !== 'quoted',
      }));
    }
    if (Array.isArray(cssFamilyList)) {
      return cssFamilyList.map((entry, index) => {
        if (typeof entry !== 'string' || entry.trim() === '') {
          throw fontStackError(
            FONT_STACK_ERROR.INVALID_CSS_VALUE,
            `resolveChain: family list entry [${index}] must be a non-empty string`,
            { index, value: entry },
          );
        }
        return { name: entry.trim(), generic: true };
      });
    }
    throw fontStackError(
      FONT_STACK_ERROR.INVALID_CSS_VALUE,
      'resolveChain: cssFamilyList must be a CSS font-family string or an array of family names',
      { valueType: typeof cssFamilyList },
    );
  }

  function resolveChain(cssFamilyList, matchOptions = {}) {
    const opts = matchOptions === undefined ? {} : matchOptions;
    if (!isPlainObject(opts)) {
      throw fontStackError(FONT_STACK_ERROR.INVALID_OPTIONS, 'resolveChain: options must be a plain object');
    }
    const weight = opts.weight === undefined ? 400 : normalizeWeight(opts.weight);
    const style = opts.style === undefined ? 'normal' : normalizeStyle(opts.style);
    const names = resolveNames(cssFamilyList);
    const chain = [];
    const seen = new Set();
    for (const { name: rawName, generic: mayResolveGeneric } of names) {
      const generic = mayResolveGeneric ? (genericMap.get(rawName.trim().toLowerCase()) ?? null) : null;
      const lookup = generic === null ? rawName : generic;
      const familyFaces = facesByFamily.get(lookup.trim().toLowerCase());
      if (!familyFaces || familyFaces.length === 0) continue;
      const best = matchFontFace(familyFaces, { weight, style });
      if (best !== null && !seen.has(best)) {
        seen.add(best);
        chain.push(best);
      }
    }
    return chain;
  }

  function hasCodePoint(face, codePoint) {
    if (!isPlainObject(face)) {
      throw fontStackError(FONT_STACK_ERROR.INVALID_FACE, 'hasCodePoint: face must be a face object');
    }
    const cp = normalizeCodePoint(codePoint);
    return lookupCoverage(face, cp);
  }

  function forCodePoint(cssFamilyList, matchOptions, codePoint) {
    const cp = normalizeCodePoint(codePoint);
    const chain = resolveChain(cssFamilyList, matchOptions);
    const visit = (index) => {
      if (index >= chain.length) return null;
      const face = chain[index];
      const covered = lookupCoverage(face, cp);
      if (isThenable(covered)) {
        return covered.then((hit) => (hit ? face : visit(index + 1)));
      }
      return covered ? face : visit(index + 1);
    };
    return visit(0);
  }

  return {
    faces: Object.freeze(pool.slice()),
    resolveChain,
    hasCodePoint,
    forCodePoint,
  };
}
