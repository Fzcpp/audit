/**
 * air-vnode 长手（longhand）值语法注册表（M697，落实 M689 C1 遗留项）。
 *
 * 契约：
 * - 只校验注册表明确登记的长手属性（见 LONGHAND_GRAMMAR_PROPERTIES）；
 *   未知属性、`--custom` 自定义属性、以及未纳入注册表的复杂属性/未展开的
 *   CSS shorthand（background、border、font、flex、gap、grid-*、animation、
 *   transition、textDecoration、cursor、fill/stroke 等 SVG/滤镜属性）保持
 *   原样存储语义（permissive），避免误拒 air-style/air-svg 解析器能消费的值。
 * - 任何属性值的 CSS-wide 关键字（inherit / initial / unset / revert /
 *   revert-layer，去空白、大小写不敏感）一律接受。
 * - 动态函数 pass-through：值（引号字符串之外）出现 var() / env() / calc() /
 *   clamp() / min() / max() / attr() / fit-content() 调用时整条声明接受
 *   （对应 CSS「含 var() 的声明解析期按语法合法处理、计算期再校验」的容错
 *   口径，同时保留 M664/M673 已锁定的 calc()/var() shorthand 行为）。
 * - 静态字面量按属性类别校验：长度/百分比（含负值策略与单位白名单）、
 *   颜色（命名色、系统色、hex、颜色函数）、整数/数字、关键字集合、
 *   transform 函数表（函数间空白可选，相邻平衡函数即可）、
 *   圆角 1-2 token 等；多 token 单值槽（如 marginTop '10px 20px'）、
 *   未知关键字（marginTop 'banana'）、负值（width '-5px'）被拒绝。
 * - 值非法时返回 false，调用方（style.mjs）忽略整条声明并保留既有条目，
 *   与 CSSOM setProperty 语义一致。
 */

const NUMBER_PATTERN = '[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:[eE][+-]?\\d+)?';
const NUMBER_RE = new RegExp(`^${NUMBER_PATTERN}$`);
const INTEGER_RE = /^[+-]?\d+$/;
const PERCENT_RE = new RegExp(`^(${NUMBER_PATTERN})%$`);
const DIMENSION_RE = new RegExp(`^(${NUMBER_PATTERN})([a-zA-Z]+)$`);

const LENGTH_UNITS = new Set((
  'px cm mm q in pt pc em rem ex ch cap ic lh rlh '
  + 'vw vh vi vb vmin vmax svw svh svi svb svmin svmax '
  + 'lvw lvh lvi lvb lvmin lvmax dvw dvh dvi dvb dvmin dvmax '
  + 'cqw cqh cqi cqb cqmin cqmax'
).split(' '));
const ANGLE_UNITS = new Set(['deg', 'grad', 'rad', 'turn']);

const CSS_WIDE_KEYWORDS = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer']);

const NAMED_COLORS = new Set((
  'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue '
  + 'blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk '
  + 'crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki '
  + 'darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen '
  + 'darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue '
  + 'dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite '
  + 'gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki '
  + 'lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan '
  + 'lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen '
  + 'lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen '
  + 'magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen '
  + 'mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream '
  + 'mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid '
  + 'palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum '
  + 'powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown '
  + 'seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen '
  + 'steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen'
).split(' '));

/** CSS 系统色（CSS Color 4 现行集 + CSS2 旧集），小写存储、大小写不敏感匹配。 */
const SYSTEM_COLORS = new Set((
  'accentcolor accentcolortext activetext buttonborder buttonface buttontext canvas canvastext '
  + 'field fieldtext graytext highlight highlighttext linktext mark marktext selecteditem '
  + 'selecteditemtext visitedtext activeborder activecaption appworkspace background buttonhighlight '
  + 'buttonshadow captiontext inactiveborder inactivecaption inactivecaptiontext infobackground infotext '
  + 'menu menutext scrollbar threeddarkshadow threedface threedhighlight threedlightshadow threedshadow '
  + 'window windowframe windowtext'
).split(' '));

const COLOR_FUNCTION_NAMES = new Set([
  'rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch',
  'color', 'color-mix', 'light-dark', 'device-cmyk', 'contrast-color',
]);

const TRANSFORM_FUNCTION_NAMES = new Set([
  'matrix', 'matrix3d', 'translate', 'translate3d', 'translatex', 'translatey', 'translatez',
  'scale', 'scale3d', 'scalex', 'scaley', 'scalez', 'rotate', 'rotate3d',
  'rotatex', 'rotatey', 'rotatez', 'skew', 'skewx', 'skewy', 'perspective',
]);

/** 按顶层空白切分（括号/引号/转义内空白不切）。 */
function splitTokens(text) {
  const out = [];
  let depth = 0;
  let quote = null;
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && i + 1 < text.length) { cur += c + text[i + 1]; i++; continue; }
    if (quote) { cur += c; if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '(') depth++;
    else if (c === ')' && depth > 0) depth--;
    if (depth === 0 && (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f')) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

function singleToken(value) {
  const tokens = splitTokens(value.trim());
  return tokens.length === 1 ? tokens[0] : null;
}

/**
 * 判定值是否为动态函数声明（var/env/calc/...）。
 * 与旧路径恒等：DYNAMIC_FUNCTION_RE = /^-?(?:var|env|calc|clamp|min|max|
 * attr|fit-content)\(/i 作用于 stripQuotedStrings 的结果——锚定串首，
 * 引号内内容被剥离（开引号变单个空格）。热路径一次前缀扫描即可复刻：
 * 串首若为引号则剥离后以空格开头、锚定必败；动态名只含字母与连字符，
 * 名内出现引号即不匹配。故只需检查可选前导 `-` 之后的动态名前缀 + `(`，
 * 与旧实现逐位等同（如 `-webkit-calc(` 不命中、引号内 `"var("` 不命中，
 * style-cssom-case 套件已钉）。省去中间字符串分配，单趟 O(1) 前缀判定。
 */
const DYNAMIC_NAMES = ['var', 'env', 'calc', 'clamp', 'min', 'max', 'attr', 'fit-content'];
function isDynamicValue(value) {
  const text = String(value);
  let start = 0;
  if (text[0] === '-') start = 1;
  const sc = text[start];
  if (!sc || !((sc >= 'a' && sc <= 'z') || (sc >= 'A' && sc <= 'Z'))) return false;
  for (let n = 0; n < DYNAMIC_NAMES.length; n++) {
    const name = DYNAMIC_NAMES[n];
    if (text.length - start <= name.length) continue;
    if (text[start + name.length] !== '(') continue;
    let ok = true;
    for (let k = 0; k < name.length; k++) {
      const ch = text[start + k];
      const low = ch >= 'A' && ch <= 'Z' ? String.fromCharCode(ch.charCodeAt(0) + 32) : ch;
      if (low !== name[k]) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

function tokenLengthPercentage(tok, { percent = true, negative = false } = {}) {
  if (!tok) return false;
  if (NUMBER_RE.test(tok)) return Number(tok) === 0;
  const pct = PERCENT_RE.exec(tok);
  if (pct) {
    if (!percent) return false;
    return negative || !(Number(pct[1]) < 0);
  }
  const dim = DIMENSION_RE.exec(tok);
  if (!dim) return false;
  if (!LENGTH_UNITS.has(dim[2].toLowerCase())) return false;
  return negative || !(Number(dim[1]) < 0);
}

function tokenNumber(tok, { negative = true } = {}) {
  if (!NUMBER_RE.test(tok)) return false;
  return negative || !(Number(tok) < 0);
}

function tokenInteger(tok, { negative = true } = {}) {
  if (!INTEGER_RE.test(tok)) return false;
  return negative || !(Number(tok) < 0);
}

function tokenAngle(tok) {
  if (NUMBER_RE.test(tok)) return Number(tok) === 0;
  const dim = DIMENSION_RE.exec(tok);
  return !!dim && ANGLE_UNITS.has(dim[2].toLowerCase());
}

/** 整串是否为单个平衡括号的函数调用，且函数名在 names 中。 */
function isSingleFunctionName(value, names) {
  const m = /^([a-zA-Z][a-zA-Z0-9-]*)\(/.exec(value);
  if (!m || !names.has(m[1].toLowerCase())) return false;
  let depth = 0;
  let quote = null;
  for (let i = m[1].length; i < value.length; i++) {
    const c = value[i];
    if (c === '\\') { i++; continue; }
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i === value.length - 1;
      if (depth < 0) return false;
    }
  }
  return false;
}

function isColorValue(value) {
  const s = value.trim();
  const low = s.toLowerCase();
  if (NAMED_COLORS.has(low) || SYSTEM_COLORS.has(low) || low === 'transparent' || low === 'currentcolor') return true;
  if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(s)) return true;
  return isSingleFunctionName(s, COLOR_FUNCTION_NAMES);
}

function isTransformList(value) {
  const s = value.trim();
  if (s.toLowerCase() === 'none') return true;
  // <transform-list> 由平衡函数串行组成，函数间空白可选（压缩样式常见粘连）。
  let i = 0;
  let count = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    const head = /^([a-zA-Z][a-zA-Z0-9-]*)\(/.exec(s.slice(i));
    if (!head || !TRANSFORM_FUNCTION_NAMES.has(head[1].toLowerCase())) return false;
    let depth = 0;
    let quote = null;
    let closed = false;
    for (let j = i + head[1].length; j < s.length; j++) {
      const c = s[j];
      if (c === '\\') { j++; continue; }
      if (quote) { if (c === quote) quote = null; continue; }
      if (c === '"' || c === "'") { quote = c; continue; }
      if (c === '(') depth++;
      else if (c === ')') {
        depth--;
        if (depth === 0) { i = j + 1; closed = true; break; }
        if (depth < 0) return false;
      }
    }
    if (!closed) return false;
    count++;
  }
  return count > 0;
}

function keywordsOnly(keywords, { min = 1, max = 1, exclusive = [] } = {}) {
  const set = new Set(keywords);
  const ex = new Set(exclusive);
  return (value) => {
    const tokens = splitTokens(value);
    if (tokens.length < min || tokens.length > max) return false;
    for (const t of tokens) {
      const low = t.toLowerCase();
      if (!set.has(low)) return false;
      if (ex.has(low) && tokens.length !== 1) return false;
    }
    return true;
  };
}

function oneOfOr(keywords, tokenCheck) {
  const set = new Set(keywords);
  return (value) => {
    const t = singleToken(value);
    if (t === null) return false;
    return set.has(t.toLowerCase()) || tokenCheck(t);
  };
}

const GRAMMARS = new Map();
function defineGrammar(names, validator) {
  const list = Array.isArray(names) ? names : [names];
  for (const name of list) GRAMMARS.set(name, validator);
}

const lengthPctNonNeg = (v) => {
  const t = singleToken(v);
  return t !== null && tokenLengthPercentage(t, { negative: false });
};
const lengthNonNeg = (v) => {
  const t = singleToken(v);
  return t !== null && tokenLengthPercentage(t, { negative: false, percent: false });
};
const lengthAny = (v) => {
  const t = singleToken(v);
  return t !== null && tokenLengthPercentage(t, { negative: true, percent: false });
};
const lengthPctOr = (keywords, { negative = false } = {}) => {
  const set = new Set(keywords);
  return (v) => {
    const t = singleToken(v);
    if (t === null) return false;
    return set.has(t.toLowerCase()) || tokenLengthPercentage(t, { negative });
  };
};
const colorGrammar = (v) => isColorValue(v);
const colorOr = (keywords) => {
  const set = new Set(keywords);
  return (v) => set.has(v.trim().toLowerCase()) || isColorValue(v);
};

// ---- 盒模型与定位（长度/百分比，负值策略按属性） ----
defineGrammar(
  ['marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'top', 'right', 'bottom', 'left'],
  lengthPctOr(['auto'], { negative: true }),
);
defineGrammar(['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'], lengthPctNonNeg);
defineGrammar(
  ['width', 'height', 'inlineSize', 'blockSize'],
  lengthPctOr(['auto', 'min-content', 'max-content', 'fit-content', 'stretch', '-webkit-fill-available', 'available']),
);
defineGrammar(
  ['minWidth', 'minHeight', 'minInlineSize', 'minBlockSize'],
  lengthPctOr(['auto', 'min-content', 'max-content', 'fit-content', 'stretch', '-webkit-fill-available']),
);
defineGrammar(
  ['maxWidth', 'maxHeight', 'maxInlineSize', 'maxBlockSize'],
  lengthPctOr(['none', 'min-content', 'max-content', 'fit-content', 'stretch', '-webkit-fill-available']),
);
defineGrammar(
  ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'outlineWidth'],
  oneOfOr(['thin', 'medium', 'thick'], (t) => tokenLengthPercentage(t, { negative: false, percent: false })),
);
defineGrammar('outlineOffset', lengthAny);
defineGrammar(
  ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius'],
  (v) => {
    const tokens = splitTokens(v);
    return tokens.length >= 1 && tokens.length <= 2
      && tokens.every((t) => tokenLengthPercentage(t, { negative: false }));
  },
);
defineGrammar('borderSpacing', (v) => {
  const tokens = splitTokens(v);
  return tokens.length >= 1 && tokens.length <= 2
    && tokens.every((t) => tokenLengthPercentage(t, { negative: false, percent: false }));
});
defineGrammar(['columnGap', 'rowGap'], oneOfOr(['normal'], lengthPctNonNeg));
defineGrammar('columnWidth', oneOfOr(['auto'], lengthNonNeg));
defineGrammar('columnCount', (v) => {
  const t = singleToken(v);
  if (t === null) return false;
  if (t.toLowerCase() === 'auto') return true;
  return tokenInteger(t, { negative: false }) && Number(t) > 0;
});
defineGrammar('letterSpacing', oneOfOr(['normal'], lengthAny));
defineGrammar('wordSpacing', oneOfOr(['normal'], (t) => tokenLengthPercentage(t, { negative: true })));
defineGrammar(
  'verticalAlign',
  lengthPctOr(['baseline', 'sub', 'super', 'text-top', 'text-bottom', 'middle', 'top', 'bottom'], { negative: true }),
);

// ---- 字体与排版 ----
defineGrammar(
  'fontSize',
  lengthPctOr(['xx-small', 'x-small', 'small', 'medium', 'large', 'x-large', 'xx-large', 'xxx-large', 'smaller', 'larger', 'math']),
);
defineGrammar('lineHeight', (v) => {
  const t = singleToken(v);
  if (t === null) return false;
  if (t.toLowerCase() === 'normal') return true;
  return tokenNumber(t, { negative: false }) || tokenLengthPercentage(t, { negative: false });
});
defineGrammar('fontWeight', (v) => {
  const t = singleToken(v);
  if (t === null) return false;
  const low = t.toLowerCase();
  if (low === 'normal' || low === 'bold' || low === 'bolder' || low === 'lighter') return true;
  if (!NUMBER_RE.test(t)) return false;
  const n = Number(t);
  return n >= 1 && n <= 1000;
});
defineGrammar('fontStyle', (v) => {
  const tokens = splitTokens(v);
  if (tokens.length === 1) {
    const low = tokens[0].toLowerCase();
    return low === 'normal' || low === 'italic' || low === 'oblique';
  }
  return tokens.length === 2 && tokens[0].toLowerCase() === 'oblique' && tokenAngle(tokens[1]);
});

// ---- Flex / 数值 ----
defineGrammar(['flexGrow', 'flexShrink'], (v) => {
  const t = singleToken(v);
  return t !== null && tokenNumber(t, { negative: false });
});
defineGrammar('flexBasis', lengthPctOr(['auto', 'content', 'min-content', 'max-content', 'fit-content'], { negative: false }));
defineGrammar('order', (v) => {
  const t = singleToken(v);
  return t !== null && tokenInteger(t, { negative: true });
});
defineGrammar('opacity', (v) => {
  const t = singleToken(v);
  if (t === null) return false;
  return tokenNumber(t, { negative: true }) || PERCENT_RE.test(t);
});
defineGrammar('zIndex', (v) => {
  const t = singleToken(v);
  if (t === null) return false;
  if (t.toLowerCase() === 'auto') return true;
  return tokenInteger(t, { negative: true });
});

// ---- 颜色 ----
defineGrammar([
  'color', 'backgroundColor', 'borderTopColor', 'borderRightColor', 'borderBottomColor',
  'borderLeftColor', 'textDecorationColor', 'textEmphasisColor', 'columnRuleColor',
], colorGrammar);
defineGrammar('caretColor', colorOr(['auto']));
defineGrammar('accentColor', colorOr(['auto']));
defineGrammar('outlineColor', colorOr(['invert', 'auto']));

// ---- 关键字集合 ----
defineGrammar('display', keywordsOnly([
  'none', 'contents', 'block', 'inline', 'run-in', 'flow', 'flow-root', 'table', 'flex',
  'grid', 'ruby', 'list-item', 'inline-block', 'inline-table', 'inline-flex', 'inline-grid',
  'table-row', 'table-row-group', 'table-header-group', 'table-footer-group', 'table-cell',
  'table-column', 'table-column-group', 'table-caption', 'ruby-base', 'ruby-text',
  'ruby-base-container', 'ruby-text-container', '-webkit-box', '-webkit-inline-box',
  '-webkit-flex', '-webkit-inline-flex', '-ms-flexbox', '-ms-inline-flexbox',
], { min: 1, max: 3, exclusive: ['none', 'contents'] }));
defineGrammar('position', keywordsOnly(['static', 'relative', 'absolute', 'fixed', 'sticky', '-webkit-sticky']));
defineGrammar('visibility', keywordsOnly(['visible', 'hidden', 'collapse']));
defineGrammar('pointerEvents', keywordsOnly([
  'auto', 'none', 'visiblepainted', 'visiblefill', 'visiblestroke', 'visible',
  'painted', 'fill', 'stroke', 'all',
]));
defineGrammar(['overflowX', 'overflowY'], keywordsOnly(['visible', 'hidden', 'clip', 'scroll', 'auto', 'overlay']));
defineGrammar('float', keywordsOnly(['left', 'right', 'none', 'inline-start', 'inline-end']));
defineGrammar('clear', keywordsOnly(['none', 'left', 'right', 'both', 'inline-start', 'inline-end']));
defineGrammar('boxSizing', keywordsOnly(['content-box', 'border-box']));
defineGrammar('direction', keywordsOnly(['ltr', 'rtl']));
defineGrammar('textAlign', keywordsOnly([
  'left', 'right', 'center', 'justify', 'start', 'end', 'match-parent', 'justify-all',
  '-webkit-left', '-webkit-right', '-webkit-center', '-webkit-auto',
]));
defineGrammar('textAlignLast', keywordsOnly(['auto', 'start', 'end', 'left', 'right', 'center', 'justify']));
defineGrammar('textTransform', keywordsOnly(
  ['none', 'capitalize', 'uppercase', 'lowercase', 'full-width', 'full-size-kana'],
  { min: 1, max: 2, exclusive: ['none'] },
));
defineGrammar('whiteSpace', keywordsOnly(['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line', 'break-spaces']));
defineGrammar('textOverflow', keywordsOnly(['clip', 'ellipsis'], { min: 1, max: 2 }));
defineGrammar('wordBreak', keywordsOnly(['normal', 'break-all', 'keep-all', 'break-word']));
defineGrammar('overflowWrap', keywordsOnly(['normal', 'break-word', 'anywhere']));
defineGrammar('flexDirection', keywordsOnly(['row', 'row-reverse', 'column', 'column-reverse']));
defineGrammar('flexWrap', keywordsOnly(['nowrap', 'wrap', 'wrap-reverse']));
const ALIGN_KEYWORDS = [
  'normal', 'stretch', 'center', 'start', 'end', 'flex-start', 'flex-end', 'self-start',
  'self-end', 'left', 'right', 'baseline', 'first', 'last', 'space-between', 'space-around',
  'space-evenly', 'safe', 'unsafe', 'anchor-center', 'legacy',
];
defineGrammar([
  'justifyContent', 'justifyItems', 'alignItems', 'alignContent', 'placeItems', 'placeContent',
], keywordsOnly(ALIGN_KEYWORDS, { min: 1, max: 3 }));
// align-self/justify-self/place-self 的初始值是 auto（叠层对齐语法另含 normal）。
defineGrammar(['justifySelf', 'alignSelf', 'placeSelf'], keywordsOnly(['auto', ...ALIGN_KEYWORDS], { min: 1, max: 3 }));
const BORDER_STYLE_KEYWORDS = ['none', 'hidden', 'dotted', 'dashed', 'solid', 'double', 'groove', 'ridge', 'inset', 'outset'];
defineGrammar(['borderTopStyle', 'borderRightStyle', 'borderBottomStyle', 'borderLeftStyle'], keywordsOnly(BORDER_STYLE_KEYWORDS));
defineGrammar('outlineStyle', keywordsOnly(['auto', ...BORDER_STYLE_KEYWORDS]));
defineGrammar('textDecorationLine', keywordsOnly(
  ['none', 'underline', 'overline', 'line-through', 'blink'],
  { min: 1, max: 3, exclusive: ['none'] },
));
defineGrammar('textDecorationStyle', keywordsOnly(['solid', 'double', 'dotted', 'dashed', 'wavy']));
defineGrammar('listStylePosition', keywordsOnly(['inside', 'outside']));
defineGrammar('objectFit', keywordsOnly(['fill', 'contain', 'cover', 'none', 'scale-down']));
defineGrammar('userSelect', keywordsOnly(['auto', 'text', 'none', 'contain', 'all']));
defineGrammar('resize', keywordsOnly(['none', 'both', 'horizontal', 'vertical', 'block', 'inline']));
// M856 表格五长手（M823 核对补齐）：table-layout auto|fixed；
// border-collapse collapse|separate；empty-cells show|hide；
// caption-side 按 CSS Tables 3 全集（top/bottom/left/right/block-start/
// block-end/inline/inline-start/inline-end，与 field-mapper vec-layout
// 的 caption-side 枚举同口径），此前注册表仅 top|bottom 会拒收合法值。
defineGrammar('tableLayout', keywordsOnly(['auto', 'fixed']));
defineGrammar('borderCollapse', keywordsOnly(['collapse', 'separate']));
defineGrammar('emptyCells', keywordsOnly(['show', 'hide']));
defineGrammar('captionSide', keywordsOnly([
  'top', 'bottom', 'left', 'right', 'block-start', 'block-end', 'inline', 'inline-start', 'inline-end',
]));
defineGrammar('writingMode', keywordsOnly(['horizontal-tb', 'vertical-rl', 'vertical-lr', 'sideways-rl', 'sideways-lr']));
defineGrammar('contain', keywordsOnly(
  ['none', 'strict', 'content', 'size', 'inline-size', 'layout', 'style', 'paint'],
  { min: 1, max: 5, exclusive: ['none', 'strict', 'content'] },
));
defineGrammar('isolation', keywordsOnly(['auto', 'isolate']));
defineGrammar('mixBlendMode', keywordsOnly([
  'normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge', 'color-burn',
  'hard-light', 'soft-light', 'difference', 'exclusion', 'hue', 'saturation', 'color',
  'luminosity', 'plus-darker', 'plus-lighter',
]));
defineGrammar('overflowAnchor', keywordsOnly(['auto', 'none']));
defineGrammar(['overscrollBehaviorX', 'overscrollBehaviorY'], keywordsOnly(['auto', 'contain', 'none']));
defineGrammar('touchAction', keywordsOnly(
  ['auto', 'none', 'pan-x', 'pan-y', 'pan-left', 'pan-right', 'pan-up', 'pan-down', 'manipulation', 'pinch-zoom'],
  { min: 1, max: 5, exclusive: ['auto', 'none', 'manipulation'] },
));
defineGrammar('scrollBehavior', keywordsOnly(['auto', 'smooth']));
defineGrammar('transformStyle', keywordsOnly(['flat', 'preserve-3d']));
defineGrammar('backfaceVisibility', keywordsOnly(['visible', 'hidden']));
defineGrammar('perspective', oneOfOr(['none'], lengthNonNeg));
defineGrammar('transform', (v) => isTransformList(v));
defineGrammar('all', () => false);

// ---- background 长手（M827）：permissive-token 语法（逗号列表逐层校验） ----
function bgLayerTokens(v) {
  const out = [];
  let depth = 0; let quote = null; let cur = '';
  const s = String(v);
  for (const c of s) {
    if (quote) { cur += c; if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '(') depth++;
    else if (c === ')' && depth > 0) depth--;
    if (c === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out.map((t) => t.trim());
}
function bgImageTokenOk(tok) {
  const low = tok.toLowerCase();
  if (low === 'none') return true;
  if (/^-?[a-z][a-z0-9-]*\($/i.test(tok)) return false;
  if (!tok.includes('(') || !tok.endsWith(')')) return false;
  return /^(url|linear-gradient|radial-gradient|conic-gradient|repeating-linear-gradient|repeating-radial-gradient|repeating-conic-gradient|image-set|cross-fade|element|paint)\(/i.test(tok);
}
defineGrammar('backgroundImage', (v) => {
  const layers = bgLayerTokens(v);
  return layers.length >= 1 && layers.every((l) => l !== '' && bgImageTokenOk(l));
});
const BG_POSITION_OK = (tok) => /^(left|right|top|bottom|center)$/i.test(tok) || /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?(?:[a-z%]+)?$/i.test(tok);
function bgPositionOk(v) {
  const layers = bgLayerTokens(v);
  return layers.length >= 1 && layers.every((l) => {
    const toks = l.split(/\s+/).filter(Boolean);
    return toks.length >= 1 && toks.length <= 2 && toks.every(BG_POSITION_OK);
  });
}
defineGrammar(['backgroundPositionX', 'backgroundPositionY'], bgPositionOk);
defineGrammar('backgroundPosition', (v) => {
  const layers = bgLayerTokens(v);
  return layers.length >= 1 && layers.every((l) => {
    const toks = l.split(/\s+/).filter(Boolean);
    return toks.length >= 1 && toks.length <= 4 && toks.every(BG_POSITION_OK);
  });
});
defineGrammar('backgroundSize', (v) => {
  const layers = bgLayerTokens(v);
  return layers.length >= 1 && layers.every((l) => {
    const toks = l.split(/\s+/).filter(Boolean);
    if (toks.length === 1) return /^(auto|cover|contain)$/i.test(toks[0]) || toks.every(BG_POSITION_OK);
    if (toks.length === 2) return toks.every((t) => /^auto$/i.test(t) || BG_POSITION_OK(t)) && !( /^(cover|contain)$/i.test(toks[0]) || /^(cover|contain)$/i.test(toks[1]) );
    return false;
  });
});
defineGrammar('backgroundRepeat', (v) => {
  const layers = bgLayerTokens(v);
  const ok = new Set(['repeat', 'repeat-x', 'repeat-y', 'no-repeat', 'space', 'round']);
  return layers.length >= 1 && layers.every((l) => {
    const toks = l.split(/\s+/).filter(Boolean);
    return toks.length >= 1 && toks.length <= 2 && toks.every((t) => ok.has(t.toLowerCase()));
  });
});
defineGrammar('backgroundAttachment', (v) => {
  const layers = bgLayerTokens(v);
  return layers.length >= 1 && layers.every((l) => /^(scroll|fixed|local)$/i.test(l.trim()));
});
defineGrammar(['backgroundOrigin', 'backgroundClip'], (v) => {
  const layers = bgLayerTokens(v);
  return layers.length >= 1 && layers.every((l) => /^(border-box|padding-box|content-box|text)$/i.test(l.trim()));
});

export const LONGHAND_GRAMMAR_PROPERTIES = Object.freeze([...GRAMMARS.keys()]);

/** 该长手属性是否由本注册表显式校验（未登记属性按 permissive 契约接受）。 */
export function hasLonghandGrammar(camelName) {
  return GRAMMARS.has(camelName);
}

const CSS_WIDE_RE = /^(?:inherit|initial|unset|revert|revert-layer)$/i;

/**
 * shorthand 声明的 wholesale 动态/CSS-wide pass-through 判定（与长手口径对齐）：
 * 整值含未加引号的 var()/env()/calc()/clamp()/min()/max()/attr()/fit-content()
 * 调用，或整值是 CSS-wide 关键字时，展开 token 不再逐项校验。
 * 供 style.mjs 的 shorthand 写入路径（_expandForWrite）使用。
 */
export function isDynamicDeclarationValue(value) {
  const trimmed = value == null ? '' : String(value).trim();
  if (trimmed === '') return false;
  if (CSS_WIDE_RE.test(trimmed)) return true;
  return isDynamicValue(trimmed);
}

/**
 * 校验 camelCase 长手属性值。空串（清除声明）与 CSS-wide 关键字恒为合法；
 * 未登记属性恒为合法；其余按注册表语法判定。
 */
export function isValidLonghandValue(camelName, value) {
  const trimmed = value == null ? '' : String(value).trim();
  if (trimmed === '') return true;
  if (CSS_WIDE_KEYWORDS.has(trimmed.toLowerCase())) return true;
  if (isDynamicValue(trimmed)) return true;
  const validator = GRAMMARS.get(camelName);
  if (!validator) return true;
  return validator(trimmed) === true;
}
