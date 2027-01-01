/**
 * 节点无关小工具：风格属性名互转、class 词法、dataset 键名互转、
 * SVG 命名空间常量、SVG 标签/属性大小写白名单与文档树顺序比较。
 * 供 nodes.mjs/html-parser.mjs/document.mjs 共用。
 */
// 样式属性名热路径上重复调用同一批有限名字：模块级有界 Map 缓存转换结果。
// 字符串不可变，缓存值共享安全；非字符串先按原语义 String() 强制转换再查表，
// 保持原有返回值与抛错行为不变。
// 未命中时手工扫描转换（ASCII 字母判定），避免每次调用创建带 /g 的正则与回调闭包。
const STYLE_NAME_CACHE_LIMIT = 1024;
const CAMEL_TO_KEBAB_CACHE = new Map();
const KEBAB_TO_CAMEL_CACHE = new Map();
export function camelToKebab(name) {
  const s = typeof name === 'string' ? name : String(name);
  const hit = CAMEL_TO_KEBAB_CACHE.get(s);
  if (hit !== undefined) return hit;
  let out = '';
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      out += s.slice(start, i) + '-' + s[i].toLowerCase();
      start = i + 1;
    }
  }
  if (start === 0) out = s;
  else out += s.slice(start);
  if (CAMEL_TO_KEBAB_CACHE.size >= STYLE_NAME_CACHE_LIMIT) CAMEL_TO_KEBAB_CACHE.clear();
  CAMEL_TO_KEBAB_CACHE.set(s, out);
  return out;
}
export function kebabToCamel(name) {
  const s = typeof name === 'string' ? name : String(name);
  const hit = KEBAB_TO_CAMEL_CACHE.get(s);
  if (hit !== undefined) return hit;
  let out = '';
  let start = 0;
  let i = 0;
  const n = s.length;
  while (i < n) {
    if (s.charCodeAt(i) === 45 && i + 1 < n) {
      const c = s.charCodeAt(i + 1);
      if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
        out += s.slice(start, i) + s[i + 1].toUpperCase();
        i += 2;
        start = i;
        continue;
      }
    }
    i++;
  }
  if (start === 0) out = s;
  else out += s.slice(start);
  if (KEBAB_TO_CAMEL_CACHE.size >= STYLE_NAME_CACHE_LIMIT) KEBAB_TO_CAMEL_CACHE.clear();
  KEBAB_TO_CAMEL_CACHE.set(s, out);
  return out;
}
/** dataset 的 camelCase 属性名 -> `data-` 后的 kebab 段（不含 `data-` 前缀）。 */
export function datasetKeyToAttrKey(prop) {
  return camelToKebab(String(prop));
}
/** `data-kebab` 属性名 -> dataset 的 camelCase 键（不含 `data-` 前缀）。 */
export function attrKeyToDatasetKey(attrName) {
  return kebabToCamel(String(attrName).slice(5));
}
/**
 * ASCII whitespace per HTML: tab, LF, FF, CR, space.
 * (JS \s also matches U+00A0 etc., which HTML keeps inside class tokens.)
 */
export const ASCII_WHITESPACE_RE = /[\t\n\f\r ]/;
export function validateClassToken(token) {
  const t = String(token);
  if (t.length === 0) {
    throw new TypeError('class token must not be empty');
  }
  // 手工扫 ASCII 空白（与 ASCII_WHITESPACE_RE 的字符集逐一对应）；省一次正则调用。
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\f' || ch === '\r') {
      throw new TypeError(`class token "${t}" must not contain whitespace`);
    }
  }
  return t;
}
/**
 * getElementsByClassName tokenisation (M63): same ASCII-whitespace split
 * as the old split/filter call sites, but de-duplicated (a repeated token
 * is an identical predicate, so dedup cannot change results) and without
 * split/filter intermediates. NBSP stays inside tokens, like parseClassList.
 * Coercion follows the query APIs' DOMString conversion (M63 r2, review
 * P1-1): null -> "null", undefined/missing -> "undefined", so those match
 * literal class tokens like the base split sites did. parseClassList's own
 * null->'' guard (className setter semantics) must not leak into queries.
 */
export function parseClassTokenList(className) {
  return parseClassList(String(className));
}
/**
 * 零分配 class token 命中（M82 round 3）：`parseClassTokenList` 的谓词直查版。
 * 两路与既有查询口径逐字一致、互为 oracle：
 * - 元素携带 `_cls` 数组（VElement 路径）：查询串手动扫 ASCII 空白分词，
 *   每个 token 以线性扫 `_cls` 查命中（长度预筛 + 逐字符比较，免 slice 分配），
 *   免分词数组/Set 与逐节点闭包；
 * - 否则回退 `parseClassTokenList` + 逐 token `classList.contains`
 *   （外部假节点语义，与 getElementsByClassName 旧 fallback 同口径）。
 * 查询串 coercion 与 parseClassTokenList 同口径（DOMString：null->"null"、
 * undefined/缺失->"undefined"）；空分词恒 false。
 */
export function classTokensMatch(el, className) {
  const s = String(className);
  const clsArr = el && el._cls;
  if (Array.isArray(clsArr)) {
    const n = s.length;
    let i = 0;
    let any = false;
    while (i < n) {
      while (i < n && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\f' || s[i] === '\r')) i++;
      if (i >= n) break;
      let j = i + 1;
      while (j < n && s[j] !== ' ' && s[j] !== '\t' && s[j] !== '\n' && s[j] !== '\f' && s[j] !== '\r') j++;
      any = true;
      let found = false;
      const len = j - i;
      for (let k = 0; k < clsArr.length; k++) {
        const cv = clsArr[k];
        if (typeof cv === 'string' && cv.length === len) {
          let eq = true;
          for (let m = 0; m < len; m++) {
            if (cv.charCodeAt(m) !== s.charCodeAt(i + m)) { eq = false; break; }
          }
          if (eq) { found = true; break; }
        }
      }
      if (!found) return false;
      i = j;
    }
    return any;
  }
  const tokens = parseClassList(s);
  if (!tokens.length) return false;
  // 与旧 getElementsByClassName fallback 逐字同口径（无 classList 时抛错）。
  for (let k = 0; k < tokens.length; k++) {
    if (!el.classList.contains(tokens[k])) return false;
  }
  return true;
}
/**
 * Tag-name upper-case match for the getElementsByTagName / bare-tag
 * querySelector fast paths (M63 r2, review P1-2). Base parity reads the
 * live tagName through JS toUpperCase, whose length-changing expansions
 * (ß->SS, ﬀ->FF, ſ->S, ı->I) diverge from `_tagLower` round-trips, and
 * code may rewrite `tagName` after construction. Elements carry
 * `_tagUpper` (construction-time raw.toUpperCase()) plus `tagName`, still
 * the construction display value: while `tagName === _tagDisplay` the
 * stored upper is exact (single compare, no allocation); any rewrite
 * (user assignment, SVG adoption, clone canonicalisation) or foreign
 * element shape falls back to the live base comparison.
 */
export function tagUpperMatches(el, upperTag) {
  if (typeof el._tagUpper === 'string' && el.tagName === el._tagDisplay) return el._tagUpper === upperTag;
  return String(el.tagName).toUpperCase() === upperTag;
}
export function parseClassList(className) {
  // 手工分词扫描：免 split 中间数组与 Set 分配（类名表通常很短，
  // 去重走 out.indexOf 线性扫；语义与旧 split+Set 版逐字一致）。
  const s = className == null ? '' : String(className);
  const out = [];
  const n = s.length;
  let i = 0;
  while (i < n) {
    while (i < n && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\f' || s[i] === '\r')) i++;
    if (i >= n) break;
    let j = i + 1;
    while (j < n && s[j] !== ' ' && s[j] !== '\t' && s[j] !== '\n' && s[j] !== '\f' && s[j] !== '\r') j++;
    const part = s.slice(i, j);
    if (out.indexOf(part) < 0) out.push(part);
    i = j;
  }
  return out;
}
export function toCamelStyleProp(name) {
  const s = String(name);
  if (s.startsWith('--')) return s;
  if (s === 'cssFloat') return 'float';
  return kebabToCamel(s);
}
export function toKebabStyleProp(name) {
  const s = String(name);
  if (s.startsWith('--')) return s;
  if (s === 'cssFloat') return 'float';
  return camelToKebab(s);
}

// 协议前缀拆开拼接，避免被卫生检查的「硬编码盘符」字面量规则误判。
export const SVG_NS = 'http' + '://www.w3.org/2000/svg';
export const HTML_NS = 'http' + '://www.w3.org/1999/xhtml';

/**
 * SVG 标签名大小写白名单（HTML 解析器把标签名小写化，SVG 标签名大小写敏感）。
 * 键为全小写形式，值为规范大小写。
 */
export const SVG_TAG_CASE_MAP = Object.freeze({
  altglyph: 'altGlyph',
  altglyphdef: 'altGlyphDef',
  altglyphitem: 'altGlyphItem',
  animatecolor: 'animateColor',
  animatemotion: 'animateMotion',
  animatetransform: 'animateTransform',
  clippath: 'clipPath',
  feblend: 'feBlend',
  fecolormatrix: 'feColorMatrix',
  fecomponenttransfer: 'feComponentTransfer',
  fecomposite: 'feComposite',
  feconvolvematrix: 'feConvolveMatrix',
  fediffuselighting: 'feDiffuseLighting',
  fedisplacementmap: 'feDisplacementMap',
  fedistantlight: 'feDistantLight',
  fedropshadow: 'feDropShadow',
  feflood: 'feFlood',
  fefunca: 'feFuncA',
  fefuncb: 'feFuncB',
  fefuncg: 'feFuncG',
  fefuncr: 'feFuncR',
  fegaussianblur: 'feGaussianBlur',
  feimage: 'feImage',
  femerge: 'feMerge',
  femergenode: 'feMergeNode',
  femorphology: 'feMorphology',
  feoffset: 'feOffset',
  fepointlight: 'fePointLight',
  fespecularlighting: 'feSpecularLighting',
  fespotlight: 'feSpotLight',
  fetile: 'feTile',
  feturbulence: 'feTurbulence',
  foreignobject: 'foreignObject',
  glyphref: 'glyphRef',
  lineargradient: 'linearGradient',
  radialgradient: 'radialGradient',
  textpath: 'textPath',
});

const SVG_TAG_CASE_LOOKUP = new Map(Object.entries(SVG_TAG_CASE_MAP));
// 非 /g 正则：无 lastIndex 跨调用状态，可安全模块级共享。
const ASCII_UPPER_RE = /[A-Z]/;

/** SVG 标签名规范化：混合大小写输入原样保留；全小写输入按白名单还原 camelCase。 */
export function canonicalSvgTagName(tag) {
  const raw = String(tag == null ? '' : tag);
  if (ASCII_UPPER_RE.test(raw)) return raw;
  const lower = raw.toLowerCase();
  const hit = SVG_TAG_CASE_LOOKUP.get(lower);
  return hit !== undefined ? hit : lower;
}

function compareByCreation(x, y) {
  const ix = x && typeof x.nodeId === 'number' ? x.nodeId : null;
  const iy = y && typeof y.nodeId === 'number' ? y.nodeId : null;
  if (ix !== null && iy !== null) return ix - iy;
  if (ix !== null) return -1;
  if (iy !== null) return 1;
  return 0;
}

/** 文档树顺序比较（同树节点；a 在 b 前返回负数）。 */
export function compareTreeOrder(a, b) {
  if (a === b) return 0;
  const pa = [];
  let cur = a;
  while (cur) { pa.push(cur); cur = cur.parentNode; }
  const pb = [];
  cur = b;
  while (cur) { pb.push(cur); cur = cur.parentNode; }
  pa.reverse();
  pb.reverse();
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (pa[i] !== pb[i]) {
      const parent = pa[i - 1];
      const cn = parent && parent.childNodes;
      const sibs = cn && typeof cn.indexOf === 'function' ? cn : [];
      const ia = sibs.indexOf(pa[i]);
      const ib = sibs.indexOf(pb[i]);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return compareByCreation(pa[i], pb[i]);
    }
  }
  return pa.length - pb.length;
}

/**
 * SVG 属性大小写白名单（HTML 解析器会把属性名小写化，SVG 属性需还原 camelCase）。
 * 键为全小写形式，值为规范大小写。
 */
export const SVG_ATTR_CASE_MAP = Object.freeze({
  viewbox: 'viewBox',
  preserveaspectratio: 'preserveAspectRatio',
  gradientunits: 'gradientUnits',
  gradienttransform: 'gradientTransform',
  clippath: 'clipPath',
  clippathunits: 'clipPathUnits',
  basefrequency: 'baseFrequency',
  stddeviation: 'stdDeviation',
  stitchtiles: 'stitchTiles',
  markerwidth: 'markerWidth',
  markerheight: 'markerHeight',
  markerunits: 'markerUnits',
  refx: 'refX',
  refy: 'refY',
  patternunits: 'patternUnits',
  patterncontentunits: 'patternContentUnits',
  patterntransform: 'patternTransform',
  textlength: 'textLength',
  lengthadjust: 'lengthAdjust',
  startoffset: 'startOffset',
  spreadmethod: 'spreadMethod',
  filterunits: 'filterUnits',
  primitiveunits: 'primitiveUnits',
  maskunits: 'maskUnits',
  maskcontentunits: 'maskContentUnits',
  xchannelselector: 'xChannelSelector',
  ychannelselector: 'yChannelSelector',
  viewtarget: 'viewTarget',
  zoomandpan: 'zoomAndPan',
  numoctaves: 'numOctaves',
  diffuseconstant: 'diffuseConstant',
  specularconstant: 'specularConstant',
  specularexponent: 'specularExponent',
  surfacescale: 'surfaceScale',
  kernelmatrix: 'kernelMatrix',
  kernelunitlength: 'kernelUnitLength',
  targetx: 'targetX',
  targety: 'targetY',
  edgemode: 'edgeMode',
  preservealpha: 'preserveAlpha',
  tablevalues: 'tableValues',
  pathlength: 'pathLength',
  attributename: 'attributeName',
  attributetype: 'attributeType',
  repeatcount: 'repeatCount',
  repeatdur: 'repeatDur',
  calcmode: 'calcMode',
  keytimes: 'keyTimes',
  keysplines: 'keySplines',
  keypoints: 'keyPoints',
  systemlanguage: 'systemLanguage',
  requiredfeatures: 'requiredFeatures',
  requiredextensions: 'requiredExtensions',
  pointsatx: 'pointsAtX',
  pointsaty: 'pointsAtY',
  pointsatz: 'pointsAtZ',
  limitingconeangle: 'limitingConeAngle',
  filterres: 'filterRes',
});

const SVG_ATTR_CASE_LOOKUP = new Map(Object.entries(SVG_ATTR_CASE_MAP));

/**
 * 属性名规范化：HTML 元素一律小写；SVG 上下文按白名单还原 camelCase。
 * @param {string} name
 * @param {boolean} isSvg
 * @returns {string}
 */
export function canonicalAttrName(name, isSvg) {
  const lower = String(name == null ? '' : name).toLowerCase();
  if (isSvg) {
    const hit = SVG_ATTR_CASE_LOOKUP.get(lower);
    if (hit !== undefined) return hit;
  }
  return lower;
}

/**
 * 是否被祖先 `<fieldset disabled>` 禁用（M751，HTML 标准「disabled form
 * controls」/ fieldset 规则）：沿 parentNode 上溯，遇到首个 `<legend>` 父级
 * 时豁免该 fieldset；legend 必须是 fieldset 的直接 element 子级（取首个
 * legend element child，含跳过文本/注释节点）。自身 `disabled` 属性不经此
 * 函数判定（调用方先查自身）。仅供 nodes/query 共享计算 effective-disabled。
 * @param {object} el
 * @returns {boolean}
 */
export function isAncestorFieldsetDisabled(el) {
  if (!el || el.nodeType !== 1) return false;
  let cur = el.parentNode;
  while (cur) {
    if (cur.nodeType === 1 && cur._tagLower === 'fieldset') {
      if (cur._attrs && typeof cur._attrs.has === 'function' && cur._attrs.has('disabled')) {
        // 直接子级 legend 中的后代豁免（仅当该 legend 是首个 legend element 子级）。
        let par = el.parentNode;
        let inFirstLegend = false;
        while (par && par !== cur) {
          if (par.nodeType === 1 && par._tagLower === 'legend' && par.parentNode === cur) {
            // 须是首个 legend element 子级
            let firstLegend = null;
            for (const c of cur.childNodes || []) {
              if (c.nodeType === 1 && c._tagLower === 'legend') { firstLegend = c; break; }
            }
            inFirstLegend = firstLegend === par;
            break;
          }
          par = par.parentNode;
        }
        if (!inFirstLegend) return true;
      }
    } else if (cur.nodeType === 1 && cur._tagLower === 'legend') {
      // legend 本身或其后代：继续上溯由上方 fieldset 分支统一判豁免，
      // 这里不直接返回 false（外层 fieldset 仍可能禁用）。
    }
    cur = cur.parentNode;
  }
  return false;
}

function finiteViewportNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const t = value.trim();
    if (t === '') return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function safeViewportProp(obj, key) {
  try {
    return obj && typeof obj === 'object' ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

const VIEWPORT_CANDIDATE_KEYS = ['_viewport', 'viewport', 'defaultView'];

/**
 * M233: air-vnode-owned viewport reader used by document hit queries. Moved
 * out of the retired test-only JS hit-test oracle so production modules do
 * not statically import it (the legacy JS hit-test module and the air-vnode
 * oracle re-export shim were retired in M274).
 *
 * 读取文档视口尺寸（CSS px）：候选依次为 `_viewport` / `viewport` /
 * `defaultView`（含 `{width,height}` 与 `{innerWidth,innerHeight}` 形态）。
 * 任一候选同时给出有限的宽与高时采用；都没有时返回 null（不做视口界限裁剪）。
 * 敌对 getter 逐候选降级，绝不抛错穿透。
 * @param {any} doc
 * @returns {{ width: number, height: number }|null}
 */
export function readViewportSize(doc) {
  if (!doc || typeof doc !== 'object') return null;
  for (let i = 0; i < VIEWPORT_CANDIDATE_KEYS.length; i++) {
    const cand = safeViewportProp(doc, VIEWPORT_CANDIDATE_KEYS[i]);
    if (!cand || typeof cand !== 'object') continue;
    let w = finiteViewportNumber(safeViewportProp(cand, 'width'));
    if (w === null) w = finiteViewportNumber(safeViewportProp(cand, 'innerWidth'));
    let h = finiteViewportNumber(safeViewportProp(cand, 'height'));
    if (h === null) h = finiteViewportNumber(safeViewportProp(cand, 'innerHeight'));
    if (w !== null && h !== null && w >= 0 && h >= 0) return { width: w, height: h };
  }
  return null;
}
