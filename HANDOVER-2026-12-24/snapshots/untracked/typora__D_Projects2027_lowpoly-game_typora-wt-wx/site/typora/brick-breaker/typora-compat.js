// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/css/selector.js
function splitSelectorList(text) {
  const parts = [];
  let depth2 = 0;
  let buffer = "";
  for (const char of String(text)) {
    if (char === "(" || char === "[") depth2++;
    else if (char === ")" || char === "]") depth2 = Math.max(0, depth2 - 1);
    if (char === "," && depth2 === 0) {
      parts.push(buffer.trim());
      buffer = "";
      continue;
    }
    buffer += char;
  }
  if (buffer.trim()) parts.push(buffer.trim());
  return parts.filter(Boolean);
}
function addSpec(target, other) {
  target[0] += other[0];
  target[1] += other[1];
  target[2] += other[2];
  return target;
}
function specificityOf(selector) {
  const text = String(selector ?? "").replace(/"[^"]*"|'[^']*'/g, '""');
  const spec = [0, 0, 0];
  let working = text;
  working = working.replace(/::[a-z-]+(?:\([^)]*\))?/gi, () => {
    spec[2] += 1;
    return " ";
  });
  working = working.replace(/:(not|is|matches|has)\(([^)]*)\)/gi, (_, __, inner) => {
    let best = [0, 0, 0];
    for (const part of splitSelectorList(inner)) {
      const candidate = specificityOf(part);
      if (compareSpecificity(candidate, best) > 0) best = candidate;
    }
    addSpec(spec, best);
    return " ";
  });
  working = working.replace(/:where\([^)]*\)/gi, " ");
  spec[0] += (working.match(/#[\w-]+/g) || []).length;
  spec[1] += (working.match(/\.[\w-]+/g) || []).length;
  spec[1] += (working.match(/\[[^\]]*\]/g) || []).length;
  spec[1] += (working.match(/:([\w-]+)(\([^)]*\))?/g) || []).length;
  const tags = working.replace(/#[\w-]+|\.[\w-]+|\[[^\]]*\]|:([\w-]+)(\([^)]*\))?/g, " ").match(/(?:^|[\s>+~])([a-z][\w-]*)/gi) || [];
  spec[2] += tags.length;
  return spec;
}
function compareSpecificity(a = [0, 0, 0], b = [0, 0, 0]) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}
function compareCascade(a, b) {
  const importantA = a.important ? 1 : 0;
  const importantB = b.important ? 1 : 0;
  if (importantA !== importantB) return importantA - importantB;
  const spec = compareSpecificity(a.specificity || [0, 0, 0], b.specificity || [0, 0, 0]);
  if (spec) return spec;
  return (a.order ?? 0) - (b.order ?? 0);
}

// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/css/media.js
var FEATURES = /* @__PURE__ */ new Set([
  "width",
  "min-width",
  "max-width",
  "height",
  "min-height",
  "max-height",
  "orientation",
  "prefers-reduced-motion",
  "prefers-color-scheme",
  "pointer",
  "hover",
  "aspect-ratio",
  "min-aspect-ratio",
  "max-aspect-ratio",
  "resolution"
]);
function mediaMatches(query, options = {}) {
  const viewport = options.viewport || {};
  const width = viewport.width ?? viewport.windowWidth ?? viewport.screenWidth;
  const height = viewport.height ?? viewport.windowHeight ?? viewport.screenHeight;
  return String(query).split(",").some((part) => {
    const text = part.trim().toLowerCase();
    if (!text) return false;
    const negated = /^not\b/.test(text);
    if (/\bprint\b/.test(text)) return false;
    const conditions = text.match(/\(([^)]+)\)/g) || [];
    if (!conditions.length) return !negated;
    const result = conditions.every((condition) => {
      const match = /^\(\s*([\w-]+)\s*:\s*([^)]+)\)$/.exec(condition);
      if (!match) return false;
      const feature = match[1];
      const value = match[2].trim();
      if (!FEATURES.has(feature)) return false;
      if (feature === "max-width") return width != null && width <= parseFloat(value);
      if (feature === "min-width") return width != null && width >= parseFloat(value);
      if (feature === "width") return width != null && Math.abs(width - parseFloat(value)) < 0.5;
      if (feature === "max-height") return height != null && height <= parseFloat(value);
      if (feature === "min-height") return height != null && height >= parseFloat(value);
      if (feature === "height") return height != null && Math.abs(height - parseFloat(value)) < 0.5;
      if (feature === "orientation") return width != null && height != null && (value === "portrait" ? height >= width : width > height);
      if (feature === "prefers-reduced-motion") {
        return (options.reducedMotion ? "reduce" : "no-preference") === value;
      }
      if (feature === "prefers-color-scheme") return (options.colorScheme || "light") === value;
      if (feature === "pointer") return (options.pointerCoarse ? "coarse" : "fine") === value;
      if (feature === "hover") return (options.pointerCoarse ? "none" : "hover") === value;
      if (feature === "aspect-ratio" || feature === "min-aspect-ratio" || feature === "max-aspect-ratio") {
        if (width == null || height == null || !height) return false;
        const ratio = width / height;
        const parts = String(value).split("/").map((n) => parseFloat(n));
        const target = parts.length > 1 ? parts[0] / parts[1] : parts[0];
        if (!Number.isFinite(target)) return false;
        if (feature === "min-aspect-ratio") return ratio >= target - 1e-6;
        if (feature === "max-aspect-ratio") return ratio <= target + 1e-6;
        return Math.abs(ratio - target) < 1e-6;
      }
      if (feature === "resolution") {
        const dppx = /dppx$/.test(value) ? parseFloat(value) : /dpi$/.test(value) ? parseFloat(value) / 96 : parseFloat(value);
        return Math.abs((options.devicePixelRatio || 1) - dppx) < 0.01;
      }
      return false;
    });
    return negated ? !result : result;
  });
}

// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/css/values.js
var MATH_FUNCTION_RE = /^(calc|min|max|clamp)\(/i;
var RUNTIME_UNIT_RE = /(?:\d|\.)(?:vw|vh|vmin|vmax|rem|em|%)/i;
var LENGTH_UNITS = /* @__PURE__ */ new Set(["px", "%", "em", "rem", "vw", "vh", "vmin", "vmax"]);
function splitTopLevel(text, separator = ",") {
  const parts = [];
  let depth2 = 0;
  let quote = "";
  let buffer = "";
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      buffer += char;
      if (char === quote && text[index - 1] !== "\\") quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      buffer += char;
      continue;
    }
    if (char === "(" || char === "[") depth2++;
    else if (char === ")" || char === "]") depth2 = Math.max(0, depth2 - 1);
    if (char === separator && depth2 === 0) {
      parts.push(buffer.trim());
      buffer = "";
      continue;
    }
    buffer += char;
  }
  if (buffer.trim()) parts.push(buffer.trim());
  return parts;
}
function tokenizeMath(source) {
  const tokens = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (/\s/.test(char)) {
      index++;
      continue;
    }
    if (char === "(") {
      tokens.push({ type: "open" });
      index++;
      continue;
    }
    if (char === ")") {
      tokens.push({ type: "close" });
      index++;
      continue;
    }
    if (char === ",") {
      tokens.push({ type: "comma" });
      index++;
      continue;
    }
    if (char === "+" || char === "-" || char === "*" || char === "/") {
      tokens.push({ type: "op", value: char });
      index++;
      continue;
    }
    const number = /^(?:\d+\.?\d*|\.\d+)/.exec(source.slice(index));
    if (number) {
      let cursor = index + number[0].length;
      const unit = /^(px|%|em|rem|vw|vh|vmin|vmax|deg|rad|turn|s|ms)/i.exec(source.slice(cursor));
      const suffix = unit ? unit[1].toLowerCase() : "";
      if (unit) cursor += unit[1].length;
      tokens.push({ type: "number", value: parseFloat(number[0]), unit: suffix });
      index = cursor;
      continue;
    }
    const fn = /^([a-z-]+)\s*\(/i.exec(source.slice(index));
    if (fn) {
      tokens.push({ type: "func", name: fn[1].toLowerCase() });
      index += fn[0].length - 1;
      continue;
    }
    tokens.push({ type: "unknown", value: char });
    index++;
  }
  return tokens;
}
function unitToPx(value, unit, context) {
  switch (unit) {
    case "":
    case "px":
      return value;
    case "%":
      return null;
    // depends on layout, cannot be resolved at build time
    case "vw":
      return context.width != null ? value * context.width / 100 : null;
    case "vh":
      return context.height != null ? value * context.height / 100 : null;
    case "vmin":
      return context.min != null ? value * context.min / 100 : null;
    case "vmax":
      return context.max != null ? value * context.max / 100 : null;
    case "rem":
      return value * (context.rootFontSize ?? 16);
    case "em":
      return context.fontSize != null ? value * context.fontSize : null;
    default:
      return null;
  }
}
function parseSum(tokens, state, context) {
  let left = parseProduct(tokens, state, context);
  while (left != null && state.index < tokens.length) {
    const token = tokens[state.index];
    if (token.type !== "op" || token.value !== "+" && token.value !== "-") break;
    state.index++;
    const right = parseProduct(tokens, state, context);
    if (right == null) return null;
    left = token.value === "+" ? left + right : left - right;
  }
  return left;
}
function parseProduct(tokens, state, context) {
  let left = parseUnary(tokens, state, context);
  while (left != null && state.index < tokens.length) {
    const token = tokens[state.index];
    if (token.type !== "op" || token.value !== "*" && token.value !== "/") break;
    state.index++;
    const right = parseUnary(tokens, state, context);
    if (right == null) return null;
    if (token.value === "*") left *= right;
    else if (right === 0) return null;
    else left /= right;
  }
  return left;
}
function parseUnary(tokens, state, context) {
  const token = tokens[state.index];
  if (token && token.type === "op" && (token.value === "+" || token.value === "-")) {
    state.index++;
    const value = parseUnary(tokens, state, context);
    if (value == null) return null;
    return token.value === "-" ? -value : value;
  }
  return parsePrimary(tokens, state, context);
}
function parseArguments(tokens, state, context) {
  const args = [];
  if (tokens[state.index]?.type === "open") state.index++;
  if (tokens[state.index]?.type === "close") {
    state.index++;
    return args;
  }
  for (; ; ) {
    const value = parseSum(tokens, state, context);
    args.push(value);
    const token = tokens[state.index];
    if (token?.type === "comma") {
      state.index++;
      continue;
    }
    if (token?.type === "close") {
      state.index++;
      break;
    }
    args.push(null);
    while (state.index < tokens.length && tokens[state.index].type !== "close") state.index++;
    if (state.index < tokens.length) state.index++;
    break;
  }
  return args;
}
function parsePrimary(tokens, state, context) {
  const token = tokens[state.index];
  if (!token) return null;
  if (token.type === "number") {
    state.index++;
    if (token.unit && !LENGTH_UNITS.has(token.unit) && token.unit !== "") return null;
    return unitToPx(token.value, token.unit, context);
  }
  if (token.type === "open") {
    state.index++;
    const value = parseSum(tokens, state, context);
    if (tokens[state.index]?.type === "close") state.index++;
    return value;
  }
  if (token.type === "func") {
    const name = token.name;
    state.index++;
    const args = parseArguments(tokens, state, context);
    if (!args.length || args.some((value) => value == null)) return null;
    if (name === "calc") return args[0];
    if (name === "min") return Math.min(...args);
    if (name === "max") return Math.max(...args);
    if (name === "clamp") {
      if (args.length < 3) return null;
      return Math.min(Math.max(args[1], args[0]), args[2]);
    }
    return null;
  }
  return null;
}
function evaluateMath(expression, context = {}) {
  const text = String(expression ?? "").trim();
  if (!MATH_FUNCTION_RE.test(text)) return null;
  const tokens = tokenizeMath(text);
  const state = { index: 0 };
  const value = parseSum(tokens, state, context);
  if (value == null || !Number.isFinite(value) || state.index !== tokens.length) return null;
  return Math.round(value * 1e3) / 1e3;
}
function isMathExpression(value) {
  return MATH_FUNCTION_RE.test(String(value ?? "").trim());
}
function coerceLength(value, context = {}) {
  if (value == null) return value;
  if (typeof value === "number") return value;
  const text = String(value).trim();
  if (!text) return text;
  if (isMathExpression(text)) {
    if (RUNTIME_UNIT_RE.test(text)) return text;
    const resolved = evaluateMath(text, context);
    return resolved == null ? text : resolved;
  }
  if (/^-?(?:\d+\.?\d*|\.\d+)px$/i.test(text)) return parseFloat(text);
  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(text)) return parseFloat(text);
  return text;
}
function coerceNumber(value) {
  if (value == null) return value;
  const text = String(value).trim();
  if (isMathExpression(text)) {
    const resolved = evaluateMath(text);
    return resolved == null ? text : resolved;
  }
  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(text)) return parseFloat(text);
  const parsed = parseFloat(text);
  return Number.isFinite(parsed) && /^[-\d.]/.test(text) ? parsed : text;
}
function boxTokens(value) {
  return splitTopLevel(String(value ?? "").replace(/\s+/g, " "), " ").filter(Boolean);
}
function parseBox(value, convert = coerceLength, context = {}) {
  const tokens = boxTokens(value);
  if (!tokens.length) return void 0;
  const values = tokens.map((token) => convert(token, context));
  const [top] = values;
  if (values.length === 1) return { top, right: top, bottom: top, left: top, all: top };
  if (values.length === 2) return { top, right: values[1], bottom: top, left: values[1], all: null };
  if (values.length === 3) return { top, right: values[1], bottom: values[2], left: values[1], all: null };
  return { top, right: values[1], bottom: values[2], left: values[3], all: null };
}
var CURRENT_COLOR_RE = /\bcurrentcolor\b/gi;
function resolveCurrentColor(value, inheritedColor) {
  const color = typeof inheritedColor === "string" ? inheritedColor.trim() : "";
  if (!color || color.toLowerCase() === "currentcolor") return value;
  if (value == null) return value;
  if (typeof value === "string") {
    if (!/\bcurrentcolor\b/i.test(value)) return value;
    return value.replace(CURRENT_COLOR_RE, color);
  }
  if (Array.isArray(value)) return value.map((item) => resolveCurrentColor(item, color));
  if (typeof value === "object") {
    const out = {};
    for (const [key, inner] of Object.entries(value)) out[key] = resolveCurrentColor(inner, color);
    return out;
  }
  return value;
}
function parseColorToken(value) {
  const text = String(value == null ? "" : value).trim().toLowerCase();
  if (!text) return null;
  if (text === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  const hex = /^#([0-9a-f]{3,8})$/.exec(text);
  if (hex) {
    const digits = hex[1];
    const pair = (index) => parseInt(digits.slice(index, index + 2), 16) / 255;
    if (digits.length === 3 || digits.length === 4) {
      const single = (index) => parseInt(digits[index] + digits[index], 16) / 255;
      return { r: single(0), g: single(1), b: single(2), a: digits.length === 4 ? single(3) : 1 };
    }
    if (digits.length === 6 || digits.length === 8) {
      return { r: pair(0), g: pair(2), b: pair(4), a: digits.length === 8 ? pair(6) : 1 };
    }
    return null;
  }
  const fn = /^(rgba?|hsla?)\(([^)]*)\)$/.exec(text);
  if (fn) {
    const parts = fn[2].split(/[\s,/]+/).filter(Boolean);
    const number = (token, scale = 255) => {
      if (token == null) return 0;
      const parsed = parseFloat(token);
      if (!Number.isFinite(parsed)) return 0;
      return token.endsWith("%") ? parsed / 100 : parsed / scale;
    };
    if (fn[1].startsWith("rgb")) {
      return { r: number(parts[0]), g: number(parts[1]), b: number(parts[2]), a: parts[3] == null ? 1 : number(parts[3], 1) };
    }
    const hue = ((parseFloat(parts[0]) || 0) % 360 + 360) % 360;
    const sat = Math.max(0, Math.min(1, number(parts[1], 100)));
    const light = Math.max(0, Math.min(1, number(parts[2], 100)));
    const chroma = (1 - Math.abs(2 * light - 1)) * sat;
    const sector = hue / 60;
    const second = chroma * (1 - Math.abs(sector % 2 - 1));
    const table = [[chroma, second, 0], [second, chroma, 0], [0, chroma, second], [0, second, chroma], [second, 0, chroma], [chroma, 0, second]];
    const [r, g, b] = table[Math.floor(sector) % 6];
    const offset = light - chroma / 2;
    return { r: r + offset, g: g + offset, b: b + offset, a: parts[3] == null ? 1 : number(parts[3], 1) };
  }
  const named = NAMED_COLORS[text];
  return named ? { ...named } : null;
}
var NAMED_COLORS = {
  black: { r: 0, g: 0, b: 0, a: 1 },
  white: { r: 1, g: 1, b: 1, a: 1 },
  red: { r: 1, g: 0, b: 0, a: 1 },
  green: { r: 0, g: 0.5, b: 0, a: 1 },
  blue: { r: 0, g: 0, b: 1, a: 1 },
  gray: { r: 0.5, g: 0.5, b: 0.5, a: 1 },
  grey: { r: 0.5, g: 0.5, b: 0.5, a: 1 }
};
function mixColorArguments(inner) {
  const parts = splitTopLevel(String(inner), ",");
  if (parts.length < 3) return null;
  const readWeight = (token) => {
    const match = /(-?[\d.]+)%\s*$/.exec(token);
    return match ? Number(match[1]) / 100 : null;
  };
  const stripWeight = (token) => token.replace(/\s*-?[\d.]+%\s*$/, "").trim();
  const left = parts[1].trim();
  const right = parts[2].trim();
  let w1 = readWeight(left);
  let w2 = readWeight(right);
  const c1 = parseColorToken(stripWeight(left));
  const c2 = parseColorToken(stripWeight(right));
  if (!c1 || !c2) return null;
  if (w1 == null && w2 == null) {
    w1 = 0.5;
    w2 = 0.5;
  } else if (w1 == null) w1 = 1 - w2;
  else if (w2 == null) w2 = 1 - w1;
  if (!(w1 + w2 > 0)) return null;
  const a1 = c1.a * w1;
  const a2 = c2.a * w2;
  const alpha = a1 + a2;
  if (!(alpha > 0)) return "rgba(0, 0, 0, 0)";
  const channel = (x, y) => Math.round((x * a1 + y * a2) / alpha * 255);
  return "rgba(" + channel(c1.r, c2.r) + ", " + channel(c1.g, c2.g) + ", " + channel(c1.b, c2.b) + ", " + Number(alpha.toFixed(3)) + ")";
}
function resolveColorMix(value) {
  let text = String(value == null ? "" : value);
  if (!/color-mix\(/i.test(text)) return text;
  for (let guard = 0; guard < 8 && /color-mix\(/i.test(text); guard += 1) {
    const next = text.replace(/color-mix\(([^()]*(?:\([^()]*\)[^()]*)*)\)/i, (match, inner) => mixColorArguments(inner) || match);
    if (next === text) break;
    text = next;
  }
  return text;
}
var BORDER_STYLE_RE = /\b(none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)\b/i;
function parseBorderShorthand(value, context = {}) {
  const text = String(value ?? "").trim();
  const widthToken = /(?:^|\s)((?:\d+\.?\d*|\.\d+)(?:px|em|rem)?)(?:\s|$)/.exec(text);
  const keyword = /\b(thin|medium|thick)\b/i.exec(text);
  let width = 0;
  if (keyword) width = keyword[1].toLowerCase() === "thin" ? 1 : keyword[1].toLowerCase() === "medium" ? 3 : 5;
  else if (widthToken) {
    width = coerceLength(widthToken[1].trim(), context);
  }
  const metricWidth = typeof width === "number" ? width : parseFloat(String(width)) || 0;
  const style = BORDER_STYLE_RE.exec(text)?.[1]?.toLowerCase() || (metricWidth > 0 ? "solid" : "none");
  const colorMatch = /(#[\da-fA-F]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|transparent|currentColor)/i.exec(text);
  return { width, style, color: colorMatch ? colorMatch[1] : "currentColor" };
}
function parseShadowLayer(value) {
  const text = String(value ?? "").trim();
  const colorMatch = /(#[\da-fA-F]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|transparent|currentColor)/i.exec(text);
  const color = colorMatch?.[1] || "rgba(0,0,0,0.35)";
  const rest = colorMatch ? text.replace(colorMatch[1], " ") : text;
  const lengths = (rest.match(/-?(?:\d+\.?\d*|\.\d+)(?:px|em|rem)?/g) || []).map(parseFloat);
  return {
    color,
    x: lengths[0] || 0,
    y: lengths[1] || 0,
    blur: lengths[2] || 0,
    spread: lengths[3] || 0,
    inset: /\binset\b/i.test(text)
  };
}
function parseShadowLayers(value) {
  const text = String(value ?? "").trim();
  if (!text || text === "none") return [];
  return splitTopLevel(text, ",").map((part) => part.trim()).filter(Boolean).map(parseShadowLayer);
}
function parseShadow(value) {
  return parseShadowLayers(value)[0] || { color: "rgba(0,0,0,0.35)", x: 0, y: 0, blur: 0, spread: 0, inset: false };
}
function parseBackground(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const layers = [];
  const unsupported = [];
  let color = null;
  const takeColor = (piece) => {
    if (color != null || NON_COLOR_KEYWORD_RE.test(piece)) return;
    if (COLOR_TOKEN_RE.test(piece)) color = piece;
  };
  for (const part of splitTopLevel(text, ",")) {
    const piece = part.trim();
    if (!piece) continue;
    let fn = splitLeadingFunction(piece);
    if (!fn) {
      const leading = /^((?:#[\da-fA-F]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|[a-zA-Z]+))\s+(.+)$/.exec(piece);
      if (leading) {
        takeColor(leading[1]);
        fn = splitLeadingFunction(leading[2].trim());
      }
    }
    if (fn && UNSUPPORTED_IMAGE_FN_RE.test(fn.name)) {
      unsupported.push(fn.name.toLowerCase());
      continue;
    }
    if (fn && /gradient$/i.test(fn.name)) {
      const layer = parseGradientLayer(fn.name, fn.args);
      if (layer) layers.push(layer);
      if (fn.rest) takeColor(fn.rest);
      continue;
    }
    if (fn && /^url$/i.test(fn.name)) {
      layers.push({ type: "image", url: fn.args.trim().replace(/^['"]|['"]$/g, "") });
      continue;
    }
    takeColor(piece);
  }
  return { type: "background", layers, color, raw: text, unsupported };
}
var COLOR_TOKEN_RE = /^(#[\da-fA-F]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|transparent|currentColor|[a-z]+)$/i;
var NON_COLOR_KEYWORD_RE = /^(none|initial|inherit|unset|revert|revert-layer|normal|auto|repeat|scroll|fixed|local|cover|contain|center|top|bottom|left|right)$/i;
var UNSUPPORTED_IMAGE_FN_RE = /^(repeating-)?conic-gradient$|^(-webkit-)?image-set$|^cross-fade$|^element$|^-webkit-gradient$/i;
function splitLeadingFunction(piece) {
  const open = piece.indexOf("(");
  if (open <= 0) return null;
  const name = piece.slice(0, open).trim();
  if (!/^[a-zA-Z-]+$/.test(name)) return null;
  let depth2 = 0;
  for (let index = open; index < piece.length; index++) {
    const char = piece[index];
    if (char === "(") depth2++;
    else if (char === ")") {
      depth2--;
      if (depth2 !== 0) continue;
      return { name, args: piece.slice(open + 1, index), rest: piece.slice(index + 1).trim() };
    }
  }
  return null;
}
var NAMED_COLOR_RE = /^(transparent|currentcolor|white|black|red|green|blue|yellow|orange|purple|gray|grey|pink|cyan|magenta|gold|silver|navy|teal|lime|maroon|olive|aqua|fuchsia)$/i;
var POSITION_RE = /^(-?(?:\d+\.?\d*|\.\d+))(px|%|em|rem|vw|vh)?$/i;
var SIZE_KEYWORD_RE = /^(closest|farthest)-(side|corner)$/i;
function splitWhitespaceTopLevel(text) {
  const out = [];
  let depth2 = 0;
  let buffer = "";
  for (const char of String(text ?? "")) {
    if (char === "(") depth2++;
    else if (char === ")") depth2 = Math.max(0, depth2 - 1);
    if (/\s/.test(char) && depth2 === 0) {
      if (buffer) out.push(buffer);
      buffer = "";
      continue;
    }
    buffer += char;
  }
  if (buffer) out.push(buffer);
  return out;
}
function isColorToken(token) {
  if (!token) return false;
  if (/^#[\da-fA-F]{3,8}$/.test(token)) return true;
  if (/^(rgba?|hsla?)\(/i.test(token)) return true;
  return NAMED_COLOR_RE.test(token);
}
function parseStops(tokens) {
  const stops = [];
  for (const token of tokens) {
    const parts = splitWhitespaceTopLevel(token);
    let color = null;
    const positions = [];
    for (const part of parts) {
      if (color == null && isColorToken(part)) {
        color = part;
        continue;
      }
      const position = POSITION_RE.exec(part);
      if (position) positions.push({ offset: parseFloat(position[1]), unit: (position[2] || "%").toLowerCase() });
    }
    if (color == null) continue;
    if (!positions.length) {
      stops.push({ color, offset: null, unit: "%" });
      continue;
    }
    for (const position of positions) {
      stops.push({ color, offset: position.offset, unit: position.unit === "px" ? "px" : "%" });
    }
  }
  return stops;
}
function parseGradientLayer(name, args) {
  const repeating = /^repeating-/i.test(name);
  const radial = /radial-gradient/i.test(name);
  const tokens = splitTopLevel(args, ",");
  const head = tokens.shift() || "";
  const layer = { type: radial ? "radial" : "linear", repeating, stops: [] };
  const headHasColor = splitWhitespaceTopLevel(head).some(isColorToken);
  if (radial) {
    if (headHasColor) {
      tokens.unshift(head);
      layer.shape = "ellipse";
      layer.size = { keyword: "farthest-corner" };
      layer.center = { x: "50%", y: "50%" };
    } else {
      const lower = head.toLowerCase();
      const at = lower.indexOf(" at ");
      const shapePart = at >= 0 ? head.slice(0, at) : head;
      const atPart = at >= 0 ? head.slice(at + 4) : "";
      let shape = "ellipse";
      const lengths = [];
      let keyword = null;
      for (const token of splitWhitespaceTopLevel(shapePart)) {
        const tokenLower = token.toLowerCase();
        if (tokenLower === "circle" || tokenLower === "ellipse") {
          shape = tokenLower;
          continue;
        }
        if (SIZE_KEYWORD_RE.test(tokenLower)) {
          keyword = tokenLower;
          continue;
        }
        const position = POSITION_RE.exec(token);
        if (position) lengths.push({ offset: parseFloat(position[1]), unit: (position[2] || "px").toLowerCase() });
      }
      layer.shape = shape;
      if (lengths.length === 1) layer.size = { rx: lengths[0], ry: shape === "circle" ? lengths[0] : null };
      else if (lengths.length >= 2) layer.size = { rx: lengths[0], ry: lengths[1] };
      else layer.size = { keyword: keyword || "farthest-corner" };
      const centerTokens = splitWhitespaceTopLevel(atPart);
      layer.center = { x: centerTokens[0] || "50%", y: centerTokens[1] || "50%" };
    }
  } else {
    const lower = head.trim().toLowerCase();
    const angle = /^(-?(?:\d+\.?\d*|\.\d+))(deg|rad|turn|grad)$/i.exec(lower);
    if (angle) {
      const value = parseFloat(angle[1]);
      const unit = angle[2].toLowerCase();
      layer.angle = unit === "deg" ? value : unit === "turn" ? value * 360 : unit === "rad" ? value * 180 / Math.PI : value * 0.9;
    } else if (/^to(\s|$)/.test(lower)) {
      layer.direction = lower.replace(/^to\s*/, "").trim();
    } else if (head.trim()) {
      tokens.unshift(head);
    }
  }
  layer.stops = parseStops(tokens);
  return layer.stops.length ? layer : null;
}

// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/ui/text.js
var DEFAULT_FONT_FALLBACK = '"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif';
function resolveDefaultFontFamily(env = globalThis) {
  if (env?.__typoraDisableUsedFontFamily === true) return DEFAULT_FONT_FALLBACK;
  const docLang = env?.document?.documentElement?.getAttribute?.("lang") || env?.document?.documentElement?.lang || "";
  const language = String(docLang || env?.navigator?.language || "").trim().toLowerCase();
  const platform = String(env?.navigator?.userAgentData?.platform || env?.navigator?.platform || "");
  if (/^zh(?:$|[-_])/.test(language)) {
    if (/mac|iphone|ipad|ipod/i.test(platform)) return '"PingFang SC"';
    if (/win/i.test(platform)) return '"Microsoft YaHei"';
    if (/linux|android/i.test(platform)) return '"Noto Sans CJK SC"';
  }
  return DEFAULT_FONT_FALLBACK;
}
var DEFAULT_FONT_FAMILY = resolveDefaultFontFamily();
var FONT_KEYWORDS = /^(inherit|initial|unset|revert|revert-layer)$/i;
var SYSTEM_FONTS = /^(caption|icon|menu|message-box|small-caption|status-bar)$/i;
var WEIGHT_KEYWORDS = { normal: 400, bold: 700, bolder: 700, lighter: 300 };
function parseFontShorthand(value, context = {}) {
  const source = String(value ?? "").trim();
  if (!source || FONT_KEYWORDS.test(source) || SYSTEM_FONTS.test(source)) return null;
  const match = /^(?:(normal|italic|oblique)\s+)?(?:(normal|bold|bolder|lighter|[1-9]00)\s+)?((?:\d*\.?\d+)(?:px|em|rem|%|pt|vw|vh)?)(?:\s*\/\s*((?:\d*\.?\d+)(?:px|em|rem|%)?))?\s+(.+)$/i.exec(source);
  if (!match) return null;
  const [, rawStyle, rawWeight, rawSize, rawLineHeight, rawFamily] = match;
  const family = rawFamily.trim();
  const fontSize = convertFontSize(rawSize, context);
  if (!family || fontSize == null) return null;
  let fontWeight = WEIGHT_KEYWORDS[(rawWeight || "normal").toLowerCase()] ?? Number(rawWeight);
  if (!Number.isFinite(fontWeight)) fontWeight = 400;
  return {
    fontStyle: (rawStyle || "normal").toLowerCase(),
    fontWeight,
    fontSize,
    lineHeight: rawLineHeight ? rawLineHeight.trim() : null,
    fontFamily: family
  };
}
function convertFontSize(token, context = {}) {
  const text = String(token ?? "").trim();
  if (!text) return null;
  const number = parseFloat(text);
  if (!Number.isFinite(number)) return null;
  const parentSize = Number(context.fontSize);
  const parentFont = Number.isFinite(parentSize) && parentSize > 0 ? parentSize : 16;
  const rootSize = Number(context.rootFontSize);
  const rootFont = Number.isFinite(rootSize) && rootSize > 0 ? rootSize : 16;
  const keepRelative = context.keepRelative === true;
  if (text.endsWith("%")) {
    if (keepRelative && !(parentSize > 0)) return text;
    return parentFont * number / 100;
  }
  if (text.endsWith("rem")) {
    if (keepRelative && !(rootSize > 0)) return text;
    return rootFont * number;
  }
  if (text.endsWith("em")) {
    if (keepRelative && !(parentSize > 0)) return text;
    return parentFont * number;
  }
  if (text.endsWith("pt")) return number * 4 / 3;
  return number;
}
function fontSizeText(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value + "px";
  const text = String(value ?? "").trim();
  if (!text) return "16px";
  if (/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(text)) return text + "px";
  return text;
}
function fontString(style = {}) {
  const fontStyle = style.fontStyle && style.fontStyle !== "normal" ? style.fontStyle + " " : "";
  const hasComponents = style.fontSize != null || style.fontFamily != null || style.fontWeight != null;
  if (!hasComponents && typeof style.font === "string" && style.font.trim() && !FONT_KEYWORDS.test(style.font.trim())) {
    const parsed = parseFontShorthand(style.font);
    if (parsed) {
      const prefix = parsed.fontStyle && parsed.fontStyle !== "normal" ? parsed.fontStyle + " " : "";
      return prefix + parsed.fontWeight + " " + fontSizeText(parsed.fontSize) + " " + parsed.fontFamily;
    }
    return style.font;
  }
  const weight = style.fontWeight || 400;
  const size = style.fontSize || 16;
  const used = globalThis.__typoraDisableUsedFontFamily !== true && typeof style.usedFontFamily === "string" && style.usedFontFamily.trim() ? style.usedFontFamily : "";
  const family = used || style.fontFamily || DEFAULT_FONT_FAMILY;
  return fontStyle + weight + " " + fontSizeText(size) + " " + family;
}
function lineHeightOf(style = {}) {
  const rawFontSize = style.fontSize;
  const fontSize = (() => {
    if (typeof rawFontSize === "number") return Number.isFinite(rawFontSize) && rawFontSize > 0 ? rawFontSize : 16;
    const text2 = String(rawFontSize ?? "").trim();
    const match = /^(-?(?:\d+\.?\d*|\.\d+))(?:px)?$/i.exec(text2);
    if (!match) return 16;
    const number2 = Number(match[1]);
    return Number.isFinite(number2) && number2 > 0 ? number2 : 16;
  })();
  const raw = style.lineHeight;
  if (raw == null || raw === "" || raw === "normal") return fontSize * 1.2;
  if (typeof raw === "number") return raw;
  const text = String(raw).trim();
  const number = parseFloat(text);
  if (!Number.isFinite(number)) return fontSize * 1.2;
  if (text.endsWith("%")) return fontSize * number / 100;
  if (text.endsWith("em")) return fontSize * number;
  if (/^[-\d.]+$/.test(text)) return fontSize * number;
  return number;
}
var measureCache = /* @__PURE__ */ new Map();
var MEASURE_CACHE_LIMIT = 4e3;
var measureGeneration = 0;
function currentMetricsRev() {
  try {
    const controller = globalThis.__typoraV2MetricsRevision;
    if (controller && typeof controller === "object" && controller.metricsRev != null) {
      const rev = Number(controller.metricsRev);
      if (Number.isFinite(rev) && rev >= 0) return Math.trunc(rev);
    }
  } catch {
  }
  const direct = Number(globalThis.__typoraMetricsRev);
  return Number.isFinite(direct) && direct >= 0 ? Math.trunc(direct) : 0;
}
function measureKey(text, font, letterSpacing, maxWidth) {
  const base = font + "|" + letterSpacing + "|" + maxWidth + "|" + text;
  if (globalThis.__typoraDisableTextMeasureCacheRev === true) return base;
  return measureGeneration + ":" + currentMetricsRev() + "|" + base;
}
function measureTextCached(ctx, text, style = {}, maxWidth = 0) {
  const content = String(text ?? "");
  const font = fontString(style);
  const letterSpacing = style.letterSpacing == null ? "" : String(style.letterSpacing);
  const key = measureKey(content, font, letterSpacing, maxWidth);
  const cached = measureCache.get(key);
  if (cached != null) return cached;
  if (ctx.font !== font) ctx.font = font;
  if ("letterSpacing" in ctx) ctx.letterSpacing = letterSpacing || "0px";
  const width = ctx.measureText(content).width;
  if (measureCache.size > MEASURE_CACHE_LIMIT) measureCache.clear();
  measureCache.set(key, width);
  return width;
}
function tokenizeText(text) {
  return String(text).match(/[A-Za-z0-9]+(?:['_-][A-Za-z0-9]+)*|\s+|./gu) || [];
}
function wrap(text, style, font, letterSpacing, width, measure) {
  const paragraphs = String(text).split("\n");
  if (style.whiteSpace === "nowrap" || width <= 0) return paragraphs;
  const lines = [];
  for (const paragraph of paragraphs) {
    let line = "";
    for (const token of tokenizeText(paragraph)) {
      const candidate = line + token;
      if (line && measure(candidate, font, letterSpacing) > width) {
        lines.push(line.trimEnd());
        line = token.trimStart();
      } else {
        line = candidate;
      }
    }
    lines.push(line.trimEnd());
  }
  return lines;
}
function wrapLines(ctx, text, style = {}, maxWidth = 0) {
  const font = fontString(style);
  const letterSpacing = style.letterSpacing == null ? "" : String(style.letterSpacing);
  const key = "lines|" + measureKey(String(text ?? ""), font, letterSpacing, maxWidth) + "|" + (style.whiteSpace || "");
  const cached = measureCache.get(key);
  if (cached) return cached;
  if (ctx.font !== font) ctx.font = font;
  if ("letterSpacing" in ctx) ctx.letterSpacing = letterSpacing || "0px";
  const lines = wrap(text, style, font, letterSpacing, maxWidth, (candidate) => {
    const candidateKey = measureKey(candidate, font, letterSpacing, 0);
    let width = measureCache.get(candidateKey);
    if (width == null) {
      width = ctx.measureText(candidate).width;
      if (measureCache.size > MEASURE_CACHE_LIMIT) measureCache.clear();
      measureCache.set(candidateKey, width);
    }
    return width;
  });
  if (measureCache.size > MEASURE_CACHE_LIMIT) measureCache.clear();
  measureCache.set(key, lines);
  return lines;
}

// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/css/transform.js
var IDENTITY = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
var multiply = (left, right) => ({
  a: left.a * right.a + left.c * right.b,
  b: left.b * right.a + left.d * right.b,
  c: left.a * right.c + left.c * right.d,
  d: left.b * right.c + left.d * right.d,
  e: left.a * right.e + left.c * right.f + left.e,
  f: left.b * right.e + left.d * right.f + left.f
});
function transformLength(value, reference, context = {}) {
  const token = String(value == null ? "" : value).trim();
  if (!token || token === "0") return 0;
  const number = parseFloat(token);
  if (!Number.isFinite(number)) return 0;
  const fontSize = context.fontSize || 16;
  const rootFontSize = context.rootFontSize || fontSize;
  const viewportWidth = context.viewportWidth || 0;
  const viewportHeight = context.viewportHeight || 0;
  if (token.endsWith("%")) return number * reference / 100;
  if (token.endsWith("rem")) return number * rootFontSize;
  if (token.endsWith("em")) return number * fontSize;
  if (token.endsWith("vmin")) return number * Math.min(viewportWidth, viewportHeight) / 100;
  if (token.endsWith("vmax")) return number * Math.max(viewportWidth, viewportHeight) / 100;
  if (token.endsWith("vw")) return number * viewportWidth / 100;
  if (token.endsWith("vh")) return number * viewportHeight / 100;
  return number;
}
function transformAngle(value) {
  const token = String(value == null ? "" : value).trim();
  const number = parseFloat(token);
  if (!Number.isFinite(number)) return 0;
  if (token.endsWith("turn")) return number * Math.PI * 2;
  if (token.endsWith("grad")) return number * Math.PI / 200;
  if (token.endsWith("deg")) return number * Math.PI / 180;
  return number;
}
function transformMatrix(style, width, height, context = {}) {
  const raw = style && style.transform;
  if (raw == null || raw === "" || raw === "none") return null;
  const text = String(raw);
  if (text.startsWith("matrix(")) {
    const parts = text.slice(7, -1).split(",").map((part) => parseFloat(part));
    return parts.length >= 6 && parts.every((value) => Number.isFinite(value)) ? { a: parts[0], b: parts[1], c: parts[2], d: parts[3], e: parts[4], f: parts[5] } : null;
  }
  let matrix = IDENTITY;
  let matched = false;
  const pattern = /(matrix3d|translate3d|translate|translateX|translateY|scale3d|scale|scaleX|scaleY|rotate|skew|skewX|skewY)\(([^)]*)\)/g;
  let match;
  while (match = pattern.exec(text)) {
    const name = match[1];
    const args = match[2].split(",").map((part) => part.trim());
    let step = null;
    if (name === "translate3d" || name === "translate" || name === "translateX" || name === "translateY") {
      const rawX = name === "translateY" ? null : args[0];
      const rawY = name === "translateX" ? null : name === "translateY" ? args[0] : args[1];
      step = {
        a: 1,
        b: 0,
        c: 0,
        d: 1,
        e: rawX == null ? 0 : transformLength(rawX, width, context),
        f: rawY == null ? 0 : transformLength(rawY, height, context)
      };
    } else if (name === "scale3d" || name === "scale" || name === "scaleX" || name === "scaleY") {
      const sxValue = args[0] == null || args[0] === "" ? "1" : args[0];
      const syValue = args[1] == null || args[1] === "" ? sxValue : args[1];
      const parsedX = parseFloat(sxValue);
      const parsedY = parseFloat(syValue);
      const sx = name === "scaleY" ? 1 : Number.isFinite(parsedX) ? parsedX : 1;
      const sy = name === "scaleX" ? 1 : Number.isFinite(parsedY) ? parsedY : 1;
      step = { a: sx, b: 0, c: 0, d: sy, e: 0, f: 0 };
    } else if (name === "rotate") {
      const radians = transformAngle(args[0]);
      step = {
        a: Math.cos(radians),
        b: Math.sin(radians),
        c: -Math.sin(radians),
        d: Math.cos(radians),
        e: 0,
        f: 0
      };
    } else {
      const tangent = Math.tan(transformAngle(args[0]));
      if (name === "skewY") step = { a: 1, b: tangent, c: 0, d: 1, e: 0, f: 0 };
      else if (name === "skew") {
        step = { a: 1, b: Math.tan(transformAngle(args[1])), c: tangent, d: 1, e: 0, f: 0 };
      } else {
        step = { a: 1, b: 0, c: tangent, d: 1, e: 0, f: 0 };
      }
    }
    matrix = multiply(matrix, step);
    matched = true;
  }
  return matched ? matrix : null;
}
function transformOrigin(style, width, height) {
  const origin = style && style.transformOrigin;
  const x = width / 2;
  const y = height / 2;
  if (origin == null || origin === "") return { x, y };
  const tokens = String(origin).trim().split(/\s+/);
  const resolve = (token, reference, fallback) => {
    if (!token) return fallback;
    if (token === "left" || token === "top") return 0;
    if (token === "right" || token === "bottom") return reference;
    if (token === "center") return reference / 2;
    const number = parseFloat(token);
    if (!Number.isFinite(number)) return fallback;
    return token.endsWith("%") ? number * reference / 100 : number;
  };
  return {
    x: resolve(tokens[0], width, x),
    y: resolve(tokens[1], height, y)
  };
}

// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/ui/layout-host.js
var host = null;
var depth = 0;
function setLayoutHost(next) {
  host = typeof next === "function" ? next : null;
}
function flushLayout() {
  if (!host || depth > 0) return false;
  depth++;
  try {
    return host() === true;
  } finally {
    depth--;
  }
}

// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/ui/animation.js
var ACTIVE = /* @__PURE__ */ new Set();
var NODE_ANIMATIONS = /* @__PURE__ */ new WeakMap();
var ACTIVE_KEYFRAMES = {};
function setActiveKeyframes(map) {
  ACTIVE_KEYFRAMES = map && typeof map === "object" && !Array.isArray(map) ? { ...map } : {};
}
function getActiveKeyframes() {
  return ACTIVE_KEYFRAMES;
}
var REDUCED_MOTION = false;
try {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    REDUCED_MOTION = !!window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
} catch {
}
function register(node, animation) {
  let set = NODE_ANIMATIONS.get(node);
  if (!set) {
    set = /* @__PURE__ */ new Set();
    NODE_ANIMATIONS.set(node, set);
  }
  set.add(animation);
  ACTIVE.add(animation);
}
function unregister(node, animation) {
  const set = NODE_ANIMATIONS.get(node);
  if (set) set.delete(animation);
  ACTIVE.delete(animation);
}
function animationsOf(node) {
  const set = node && NODE_ANIMATIONS.get(node);
  return set ? [...set] : [];
}
function activeAnimationsOf(node) {
  return animationsOf(node).filter((animation) => animation.playState === "running" || animation.playState === "paused");
}
function cancelAnimationsFor(node) {
  for (const animation of animationsOf(node)) animation.cancel();
}
function recomputeOverlay(node) {
  if (!node) return;
  const set = NODE_ANIMATIONS.get(node);
  let merged = {};
  if (set) {
    for (const animation of set) {
      if (animation._applied && animation._style) merged = { ...merged, ...animation._style };
    }
  }
  const previous = node._animatedStyle || {};
  if (stylesEqual(previous, merged)) return;
  if (Object.keys(merged).length) node._animatedStyle = merged;
  else delete node._animatedStyle;
  let layoutChanged = false;
  for (const key of /* @__PURE__ */ new Set([...Object.keys(previous), ...Object.keys(merged)])) {
    if (previous[key] !== merged[key] && layoutPropertyCheck(key)) {
      layoutChanged = true;
      break;
    }
  }
  node.markDirty(layoutChanged ? "layout" : "paint");
}
function stylesEqual(a, b) {
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (const key of ak) if (a[key] !== b[key]) return false;
  return true;
}
var EASE_CURVES = {
  linear: [0, 0, 1, 1],
  ease: [0.25, 0.1, 0.25, 1],
  "ease-in": [0.42, 0, 1, 1],
  "ease-out": [0, 0, 0.58, 1],
  "ease-in-out": [0.42, 0, 0.58, 1]
};
function cubicBezier(x1, y1, x2, y2) {
  if (x1 === y1 && x2 === y2) return (t) => t;
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  const sampleX = (t) => ((ax * t + bx) * t + cx) * t;
  const sampleY = (t) => ((ay * t + by) * t + cy) * t;
  const slopeX = (t) => (3 * ax * t + 2 * bx) * t + cx;
  return (progress) => {
    if (progress <= 0) return 0;
    if (progress >= 1) return 1;
    let t = progress;
    for (let i = 0; i < 8; i++) {
      const error = sampleX(t) - progress;
      if (Math.abs(error) < 1e-6) return sampleY(t);
      const slope = slopeX(t);
      if (Math.abs(slope) < 1e-6) break;
      const next = t - error / slope;
      if (next < 0 || next > 1) break;
      t = next;
    }
    let low = 0;
    let high = 1;
    t = progress;
    for (let i = 0; i < 24; i++) {
      const x = sampleX(t);
      if (Math.abs(x - progress) < 1e-6) break;
      if (x < progress) low = t;
      else high = t;
      t = (low + high) / 2;
    }
    return sampleY(t);
  };
}
var LINEAR = (t) => t;
function resolveEasing(spec) {
  const text = String(spec == null ? "" : spec).trim().toLowerCase();
  if (!text || text === "linear") return LINEAR;
  if (Object.prototype.hasOwnProperty.call(EASE_CURVES, text)) {
    return cubicBezier(...EASE_CURVES[text]);
  }
  const match = /^cubic-bezier\s*\(([^)]*)\)/.exec(text);
  if (match) {
    const parts = match[1].split(",").map((part) => parseFloat(part.trim()));
    if (parts.length === 4 && parts.every((value) => Number.isFinite(value))) {
      return cubicBezier(parts[0], parts[1], parts[2], parts[3]);
    }
  }
  if (text === "step-start") return () => 0;
  if (text === "step-end") return (t) => t >= 1 ? 1 : 0;
  const steps = /^steps\s*\(\s*(\d+)\s*(?:,\s*(start|end))?\s*\)/.exec(text);
  if (steps) {
    const count = Math.max(1, Number(steps[1]));
    const edge = steps[2] === "start" ? Math.ceil : Math.floor;
    return (t) => edge(t * count) / count;
  }
  return LINEAR;
}
var camelKey = (key) => String(key).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
function splitCssList(value) {
  const parts = [];
  let depth2 = 0;
  let quote = "";
  let buffer = "";
  for (const char of String(value == null ? "" : value)) {
    if (quote) {
      buffer += char;
      if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      buffer += char;
      continue;
    }
    if (char === "(") depth2++;
    else if (char === ")") depth2 = Math.max(0, depth2 - 1);
    if (char === "," && depth2 === 0) {
      const part = buffer.trim();
      if (part) parts.push(part);
      buffer = "";
      continue;
    }
    buffer += char;
  }
  const last = buffer.trim();
  if (last) parts.push(last);
  return parts;
}
function parseKeyframeOffset(raw) {
  if (typeof raw === "number") return Math.min(1, Math.max(0, raw));
  const text = String(raw == null ? "" : raw).trim().toLowerCase();
  if (text === "from") return 0;
  if (text === "to") return 1;
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))\s*(%)?$/.exec(text);
  if (!match) return null;
  const number = parseFloat(match[1]);
  const value = match[2] ? number / 100 : number;
  return Math.min(1, Math.max(0, value));
}
function compiledKeyframesToFrames(frames) {
  if (!Array.isArray(frames)) return [];
  return frames.map((frame) => {
    const out = { ...frame && frame.style || {} };
    const offset = parseKeyframeOffset(frame && frame.offset);
    if (offset != null) out.offset = offset;
    return out;
  });
}
function interpolateValue(from, to, t) {
  const left = String(from == null ? "" : from).trim();
  const right = String(to == null ? "" : to).trim();
  const parse = (token) => {
    const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(.*)$/.exec(token);
    if (!match) return null;
    return { number: parseFloat(match[1]), unit: match[2].trim() };
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return t < 0.5 ? left : right;
  if (a.unit !== b.unit) {
    return t < 0.5 ? left : right;
  }
  const value = a.number + (b.number - a.number) * t;
  return `${Math.round(value * 1e4) / 1e4}${a.unit}`;
}
var TRANSFORM_SPEC = {
  translate: ["0px", "0px"],
  translatex: ["0px"],
  translatey: ["0px"],
  translatez: ["0px"],
  scale: ["1", "1"],
  scalex: ["1"],
  scaley: ["1"],
  rotate: ["0deg"],
  skew: ["0deg", "0deg"],
  skewx: ["0deg"],
  skewy: ["0deg"]
};
function parseFunctions(value) {
  const text = String(value == null ? "" : value).trim();
  if (!text || text === "none") return [];
  const functions = [];
  const pattern = /([a-zA-Z][\w-]*)\s*\(([^)]*)\)/g;
  let match;
  while (match = pattern.exec(text)) {
    functions.push({
      name: match[1].toLowerCase(),
      args: match[2].split(",").map((part) => part.trim()).filter(Boolean)
    });
  }
  return functions;
}
function parseTransform(value) {
  return parseFunctions(value);
}
function unitOf(token) {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(.*)$/.exec(String(token == null ? "" : token).trim());
  return match ? match[2].trim() : null;
}
function interpolateTransform(from, to, t) {
  const left = parseTransform(from);
  const right = parseTransform(to);
  const rightByName = /* @__PURE__ */ new Map();
  for (const fn of right) {
    if (!rightByName.has(fn.name)) rightByName.set(fn.name, []);
    rightByName.get(fn.name).push(fn);
  }
  const taken = /* @__PURE__ */ new Map();
  const pieces = [];
  for (const fn of left) {
    const options = rightByName.get(fn.name) || [];
    const index = taken.get(fn.name) || 0;
    taken.set(fn.name, index + 1);
    const other = options[index];
    const identity = TRANSFORM_SPEC[fn.name] || [];
    const count = Math.max(fn.args.length, other ? other.args.length : 0, 1);
    const args = [];
    for (let i = 0; i < count; i++) {
      const a = fn.args[i] != null ? fn.args[i] : identity[i] || "0";
      const b = other && other.args[i] != null ? other.args[i] : identity[i] || "0";
      args.push(interpolateValue(a, b, t));
    }
    pieces.push(`${fn.name}(${args.join(", ")})`);
  }
  for (const [name, functions] of rightByName) {
    const identity = TRANSFORM_SPEC[name] || [];
    const fromIndex = taken.get(name) || 0;
    for (let i = fromIndex; i < functions.length; i++) {
      const target = functions[i].args;
      const count = Math.max(target.length, 1);
      const args = [];
      for (let j = 0; j < count; j++) {
        args.push(interpolateValue(identity[j] || "0", target[j] != null ? target[j] : identity[j] || "0", t));
      }
      pieces.push(`${name}(${args.join(", ")})`);
    }
  }
  return pieces.length ? pieces.join(" ") : "none";
}
var FILTER_SPEC = {
  blur: ["0px"],
  brightness: ["1"],
  contrast: ["1"],
  grayscale: ["0"],
  "hue-rotate": ["0deg"],
  invert: ["0"],
  opacity: ["1"],
  saturate: ["1"],
  sepia: ["0"]
};
function interpolateFilter(from, to, t) {
  const rightText = String(to == null ? "" : to).trim();
  const leftText = String(from == null ? "" : from).trim();
  const left = parseFunctions(leftText);
  const right = parseFunctions(rightText);
  if (!left.length && !right.length) return "none";
  const identity = (fn) => ({
    name: fn.name,
    args: (FILTER_SPEC[fn.name] || fn.args.map(() => "0")).slice()
  });
  const leftFns = left.length ? left : right.map(identity);
  const rightFns = right.length ? right : left.map(identity);
  for (const fn of [...leftFns, ...rightFns]) {
    if (!FILTER_SPEC[fn.name]) return rightText || "none";
  }
  const rightByName = /* @__PURE__ */ new Map();
  for (const fn of rightFns) {
    if (!rightByName.has(fn.name)) rightByName.set(fn.name, []);
    rightByName.get(fn.name).push(fn);
  }
  const taken = /* @__PURE__ */ new Map();
  const pieces = [];
  for (const fn of leftFns) {
    const options = rightByName.get(fn.name) || [];
    const index = taken.get(fn.name) || 0;
    taken.set(fn.name, index + 1);
    const other = options[index] || { name: fn.name, args: FILTER_SPEC[fn.name] };
    const count = Math.max(fn.args.length, other.args.length, 1);
    const args = [];
    for (let i = 0; i < count; i++) {
      const a = fn.args[i] != null ? fn.args[i] : FILTER_SPEC[fn.name][i] || "0";
      const b = other.args[i] != null ? other.args[i] : FILTER_SPEC[fn.name][i] || "0";
      const ua = unitOf(a);
      const ub = unitOf(b);
      if (ua == null || ub == null || ua !== ub) return rightText || "none";
      args.push(interpolateValue(a, b, t));
    }
    pieces.push(`${fn.name}(${args.join(", ")})`);
  }
  for (const [name, functions] of rightByName) {
    for (let i = taken.get(name) || 0; i < functions.length; i++) {
      const target = functions[i].args;
      const count = Math.max(target.length, 1);
      const args = [];
      for (let j = 0; j < count; j++) {
        const a = FILTER_SPEC[name][j] || "0";
        const b = target[j] != null ? target[j] : a;
        const ua = unitOf(a);
        const ub = unitOf(b);
        if (ua == null || ub == null || ua !== ub) return rightText || "none";
        args.push(interpolateValue(a, b, t));
      }
      pieces.push(`${name}(${args.join(", ")})`);
    }
  }
  return pieces.length ? pieces.join(" ") : "none";
}
function interpolateClipPath(from, to, t) {
  const rightText = String(to == null ? "" : to).trim();
  const leftText = String(from == null ? "" : from).trim();
  const left = parseFunctions(leftText);
  const right = parseFunctions(rightText);
  if (left.length !== 1 || right.length !== 1 || left[0].name !== right[0].name) {
    return rightText || "none";
  }
  const name = left[0].name;
  const a = left[0].args;
  const b = right[0].args;
  if (name === "inset") {
    const la = a.join(" ").split(/\s+/).filter(Boolean);
    const lb = b.join(" ").split(/\s+/).filter(Boolean);
    if (la.some((token) => /round/i.test(token)) || lb.some((token) => /round/i.test(token))) return rightText;
    if (la.length !== lb.length || !la.length) return rightText;
    const out = [];
    for (let i = 0; i < la.length; i++) {
      if (unitOf(la[i]) == null || unitOf(la[i]) !== unitOf(lb[i])) return rightText;
      out.push(interpolateValue(la[i], lb[i], t));
    }
    return `inset(${out.join(" ")})`;
  }
  if (name === "circle") {
    const parseCircle = (args) => {
      const flat = args.join(" ").split(/\s+/).filter(Boolean);
      const at = flat.indexOf("at");
      const radius = flat[0];
      const position = at >= 0 ? flat.slice(at + 1) : [];
      if (!radius || !Number.isFinite(parseFloat(radius))) return null;
      if (at >= 0 && flat.slice(1, at).length) return null;
      if (at < 0 && flat.length > 1) return null;
      if (position.some((token) => !Number.isFinite(parseFloat(token)))) return null;
      return { radius, position, at: at >= 0 };
    };
    const ca = parseCircle(a);
    const cb = parseCircle(b);
    if (!ca || !cb || ca.at !== cb.at || ca.position.length !== cb.position.length) return rightText;
    if (unitOf(ca.radius) == null || unitOf(ca.radius) !== unitOf(cb.radius)) return rightText;
    const out = [interpolateValue(ca.radius, cb.radius, t)];
    if (ca.at) {
      out.push("at");
      for (let i = 0; i < ca.position.length; i++) {
        if (unitOf(ca.position[i]) == null || unitOf(ca.position[i]) !== unitOf(cb.position[i])) return rightText;
        out.push(interpolateValue(ca.position[i], cb.position[i], t));
      }
    }
    return `circle(${out.join(" ")})`;
  }
  if (name === "polygon") {
    const pa = a.map((point) => point.split(/\s+/).filter(Boolean));
    const pb = b.map((point) => point.split(/\s+/).filter(Boolean));
    if (pa.length !== pb.length) return rightText;
    const points = [];
    for (let i = 0; i < pa.length; i++) {
      if (pa[i].length !== pb[i].length) return rightText;
      const coords = [];
      for (let j = 0; j < pa[i].length; j++) {
        if (unitOf(pa[i][j]) == null || unitOf(pa[i][j]) !== unitOf(pb[i][j])) return rightText;
        coords.push(interpolateValue(pa[i][j], pb[i][j], t));
      }
      points.push(coords.join(" "));
    }
    return `polygon(${points.join(", ")})`;
  }
  return rightText;
}
var LENGTH_ANIM_PROPS = /* @__PURE__ */ new Set([
  "width",
  "height",
  "minWidth",
  "minHeight",
  "maxWidth",
  "maxHeight",
  "top",
  "right",
  "bottom",
  "left",
  "marginTop",
  "marginRight",
  "marginBottom",
  "marginLeft",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "flexBasis",
  "rowGap",
  "columnGap",
  "gap"
]);
var SUPPORTED_PROPS = /* @__PURE__ */ new Set([
  "transform",
  "opacity",
  "color",
  "backgroundColor",
  "borderColor",
  "borderTopColor",
  "borderRightColor",
  "borderBottomColor",
  "borderLeftColor",
  "boxShadow",
  "filter",
  "clipPath",
  ...LENGTH_ANIM_PROPS
]);
var DEFAULT_LAYOUT_CHECK = (key) => LENGTH_ANIM_PROPS.has(key);
var layoutPropertyCheck = DEFAULT_LAYOUT_CHECK;
function setAnimationLayoutPropertyCheck(check) {
  layoutPropertyCheck = typeof check === "function" ? check : DEFAULT_LAYOUT_CHECK;
}
var COLOR_PROPS = /* @__PURE__ */ new Set([
  "color",
  "backgroundColor",
  "borderColor",
  "borderTopColor",
  "borderRightColor",
  "borderBottomColor",
  "borderLeftColor"
]);
function normalizeKeyframes(input) {
  let frames = [];
  if (Array.isArray(input)) {
    frames = input.map((frame) => ({ ...frame || {} }));
  } else if (input && typeof input === "object") {
    const properties = {};
    for (const [key, value] of Object.entries(input)) {
      if (key === "offset" || !Array.isArray(value)) continue;
      properties[camelKey(key)] = value;
    }
    const offsets = Array.isArray(input.offset) ? input.offset : null;
    const count = Object.values(properties).reduce((max, values) => Math.max(max, values.length), 0);
    for (let i = 0; i < count; i++) {
      const frame = {};
      for (const [key, values] of Object.entries(properties)) {
        if (values[i] != null) frame[key] = values[i];
      }
      if (offsets && offsets[i] != null) frame.offset = offsets[i];
      frames.push(frame);
    }
  }
  if (!frames.length) return {};
  const clamp2 = (value) => Math.min(1, Math.max(0, value));
  const known = [];
  frames.forEach((frame, index) => {
    const value = Number(frame.offset);
    if (frame.offset != null && Number.isFinite(value)) known.push([index, clamp2(value)]);
  });
  if (known.length) {
    for (let i = 0; i < known[0][0]; i++) frames[i].offset = 0;
    for (let k = 0; k < known.length; k++) {
      const [startIndex, startValue] = known[k];
      frames[startIndex].offset = startValue;
      const next = known[k + 1];
      if (!next) continue;
      for (let i = startIndex + 1; i < next[0]; i++) {
        frames[i].offset = startValue + (next[1] - startValue) * (i - startIndex) / (next[0] - startIndex);
      }
    }
    const last = known[known.length - 1];
    for (let i = last[0] + 1; i < frames.length; i++) frames[i].offset = 1;
  } else {
    frames.forEach((frame, index) => {
      frame.offset = frames.length === 1 ? 0 : index / (frames.length - 1);
    });
  }
  frames.sort((a, b) => a.offset - b.offset);
  const tracks = {};
  for (const frame of frames) {
    for (const key of Object.keys(frame)) {
      if (key === "offset" || !SUPPORTED_PROPS.has(key)) continue;
      if (!tracks[key]) tracks[key] = [];
      const rawValue = frame[key];
      const value = LENGTH_ANIM_PROPS.has(key) && typeof rawValue === "number" ? rawValue + "px" : rawValue;
      tracks[key].push({ offset: frame.offset, value });
    }
  }
  return tracks;
}
function lerpNumber(from, to, t) {
  const a = Number(from);
  const b = Number(to);
  if (!Number.isFinite(a)) return b;
  if (!Number.isFinite(b)) return a;
  return a + (b - a) * t;
}
var NAMED_COLORS2 = {
  transparent: [0, 0, 0, 0],
  black: [0, 0, 0, 1],
  white: [255, 255, 255, 1],
  red: [255, 0, 0, 1],
  green: [0, 128, 0, 1],
  blue: [0, 0, 255, 1],
  yellow: [255, 255, 0, 1],
  orange: [255, 165, 0, 1],
  gray: [128, 128, 128, 1],
  grey: [128, 128, 128, 1],
  silver: [192, 192, 192, 1],
  pink: [255, 192, 203, 1]
};
function parseColor(value) {
  const text = String(value == null ? "" : value).trim().toLowerCase();
  if (!text) return null;
  if (text === "transparent") return [0, 0, 0, 0];
  if (Object.prototype.hasOwnProperty.call(NAMED_COLORS2, text)) return NAMED_COLORS2[text].slice();
  if (text.startsWith("#")) {
    const hex = text.slice(1);
    const part = (index, length) => parseInt(hex.substr(index, length), 16);
    if (hex.length === 3) return [part(0, 1) * 17, part(1, 1) * 17, part(2, 1) * 17, 1];
    if (hex.length === 4) return [part(0, 1) * 17, part(1, 1) * 17, part(2, 1) * 17, part(3, 1) * 17 / 255];
    if (hex.length === 6) return [part(0, 2), part(2, 2), part(4, 2), 1];
    if (hex.length === 8) return [part(0, 2), part(2, 2), part(4, 2), part(6, 2) / 255];
    return null;
  }
  const match = /^rgba?\(([^)]*)\)$/.exec(text);
  if (!match) return null;
  const parts = match[1].split(/[\s,/]+/).filter(Boolean).map((token) => token.endsWith("%") ? parseFloat(token) * 2.55 : parseFloat(token));
  if (parts.length < 3 || !parts.slice(0, 3).every(Number.isFinite)) return null;
  const alpha = parts.length > 3 && Number.isFinite(parts[3]) ? parts[3] : 1;
  return [parts[0], parts[1], parts[2], alpha];
}
var clamp = (value, max) => Math.min(max, Math.max(0, value));
var round3 = (value) => Math.round(value * 1e3) / 1e3;
function interpolateColor(from, to, t) {
  const a = parseColor(from);
  const b = parseColor(to);
  if (!a || !b) return t < 0.5 ? String(from == null ? "" : from) : String(to == null ? "" : to);
  return `rgba(${round3(clamp(a[0] + (b[0] - a[0]) * t, 255))}, ${round3(clamp(a[1] + (b[1] - a[1]) * t, 255))}, ${round3(clamp(a[2] + (b[2] - a[2]) * t, 255))}, ${round3(clamp(a[3] + (b[3] - a[3]) * t, 1))})`;
}
function splitTokens(value) {
  const parts = [];
  let depth2 = 0;
  let quote = "";
  let buffer = "";
  for (const char of String(value == null ? "" : value)) {
    if (quote) {
      buffer += char;
      if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      buffer += char;
      continue;
    }
    if (char === "(") depth2++;
    else if (char === ")") depth2 = Math.max(0, depth2 - 1);
    if (/\s/.test(char) && depth2 === 0) {
      if (buffer) parts.push(buffer);
      buffer = "";
      continue;
    }
    buffer += char;
  }
  if (buffer) parts.push(buffer);
  return parts;
}
function parseShadowOne(raw) {
  const text = String(raw == null ? "" : raw).trim();
  if (!text || text.toLowerCase() === "none") return null;
  const tokens = splitTokens(text);
  if (!tokens.length) return null;
  let color = null;
  const lengths = [];
  let inset = false;
  let unsupported = false;
  for (const token of tokens) {
    if (token.toLowerCase() === "inset") {
      inset = true;
      continue;
    }
    if (parseColor(token)) {
      color = token;
      continue;
    }
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[a-z%]+)?$/i.test(token)) {
      lengths.push(/[a-z%]$/i.test(token) ? token : `${token}px`);
      continue;
    }
    unsupported = true;
  }
  return { color, lengths, inset, unsupported, raw: text };
}
function parseShadowList(value) {
  const text = String(value == null ? "" : value).trim();
  if (!text || text.toLowerCase() === "none") return null;
  return splitCssList(text).map(parseShadowOne);
}
var ZERO_SHADOW = {
  color: "transparent",
  lengths: ["0px", "0px", "0px", "0px"],
  inset: false,
  unsupported: false,
  raw: "0 0 0px 0px transparent"
};
function interpolateOneShadow(a, b, t) {
  if (!a || !b || a.unsupported || b.unsupported || a.inset !== b.inset) return b ? b.raw : "";
  const count = Math.max(a.lengths.length, b.lengths.length);
  const pieces = [];
  for (let i = 0; i < count; i++) {
    const left = a.lengths[i] || "0px";
    const right = b.lengths[i] || "0px";
    const ul = unitOf(left);
    const ur = unitOf(right);
    if (ul == null || ur == null || ul !== ur) return b.raw;
    pieces.push(interpolateValue(left, right, t));
  }
  const fromColor = a.color || "transparent";
  const toColor = b.color || "transparent";
  if (parseColor(fromColor) && parseColor(toColor)) pieces.push(interpolateColor(fromColor, toColor, t));
  else pieces.push(toColor);
  if (a.inset || b.inset) pieces.push("inset");
  return pieces.join(" ");
}
function interpolateBoxShadow(from, to, t) {
  const a = parseShadowList(from);
  const b = parseShadowList(to);
  if (!a || !b) return t < 0.5 ? String(from == null ? "" : from) : String(to == null ? "" : to);
  const count = Math.max(a.length, b.length);
  const pieces = [];
  for (let i = 0; i < count; i++) {
    pieces.push(interpolateOneShadow(a[i] || ZERO_SHADOW, b[i] || ZERO_SHADOW, t));
  }
  return pieces.join(", ");
}
var Animation = class {
  constructor(node, tracks, options = {}) {
    this.node = node;
    this.tracks = tracks;
    this.duration = Math.max(0, Number(options.duration) || 0);
    this.delay = Number(options.delay) || 0;
    this.iterations = options.iterations == null ? 1 : Number(options.iterations) || 0;
    this.fill = String(options.fill || "none").toLowerCase();
    if (this.fill === "auto") this.fill = "none";
    this.direction = String(options.direction || "normal").toLowerCase();
    this.easing = resolveEasing(options.easing);
    this.playbackRate = Number(options.playbackRate) || 1;
    this.animationName = String(options.animationName || options.name || "");
    this.pseudoElement = String(options.pseudoElement || "");
    if (this._instant) {
      this.duration = Math.min(this.duration, 0.01);
      this.delay = 0;
      if (!Number.isFinite(this.iterations) || this.iterations > 1) this.iterations = 1;
    }
    this.onfinish = null;
    this.oncancel = null;
    this.onanimationstart = null;
    this.onanimationiteration = null;
    this.onanimationend = null;
    this.finished = new Promise((resolve) => {
      this._resolveFinished = resolve;
    });
    this.playState = "running";
    this._time = 0;
    this._lastNow = null;
    this._startTime = null;
    this._style = null;
    this._applied = false;
    this._cancelled = false;
    this._listeners = /* @__PURE__ */ new Map();
    this._started = false;
    this._lastIteration = 0;
    register(node, this);
  }
  get currentTime() {
    return this._time;
  }
  get startTime() {
    return this._startTime;
  }
  /** Reduced motion, or a <=1ms animation, is over in a single tick. */
  /**
   * Reduced motion, or a <=1ms animation, is over in a single tick.
   * 只对 CSS animation / transition 生效：原版浏览器不会因为系统「减少动态效果」
   * 禁用 `Element.animate()`；羊了个羊的飞牌弧线就是 WAAPI，之前被一并压成
   * 0.01ms，牌直接出现在卡槽里（reduced-motion 用户看不到飞行）。
   */
  get _instant() {
    return REDUCED_MOTION && (this._cssAnimation || this._transition) || this.duration > 0 && this.duration <= 1;
  }
  /**
   * CSS animation events are separate from Web Animations' `onfinish`:
   * listeners registered through addEventListener/removeEventListener and the
   * `onanimationstart` / `onanimationiteration` / `onanimationend` callbacks on
   * this Animation object both fire, and a bubbling copy goes to its node.
   */
  _animationEvent(type, elapsedTime) {
    const event = {
      type,
      animationName: this.animationName,
      // Callers pass active time in ms; the DOM event reports seconds.
      elapsedTime: Math.max(0, (Number(elapsedTime) || 0) / 1e3),
      pseudoElement: this.pseudoElement,
      target: this,
      currentTarget: this
    };
    this._emit(type, event);
    const handler = this["on" + type];
    if (typeof handler === "function") handler.call(this, event);
    if (this.node && typeof this.node.dispatchEvent === "function") {
      this.node.dispatchEvent({
        ...event,
        target: this.node,
        currentTarget: this.node,
        bubbles: true
      });
    }
  }
  _animationStart(elapsedTime) {
    if (this._started) return;
    this._started = true;
    this._animationEvent("animationstart", elapsedTime);
  }
  /**
   * Jump to a local time without advancing the clock. Used to paint the first
   * frame immediately (including negative delays) when an animation is built
   * from computed style, so no frame flickers back to the base style.
   */
  seek(local) {
    if (this._cancelled) return;
    const activeDuration = this.duration * this.iterations;
    if (activeDuration <= 0 || local >= activeDuration) {
      this._applyEnd();
      return;
    }
    if (local < 0) {
      if (this.fill === "backwards" || this.fill === "both") this._render(0);
      else this._clear();
      return;
    }
    this._animationStart(local);
    this._renderAt(local);
  }
  /** Advance from an absolute timestamp (rAF timestamp or performance.now()). */
  tick(now) {
    if (this._cancelled) return;
    if (this._instant) {
      if (this.playState !== "running") return;
      if (this._lastNow == null) {
        this._lastNow = now;
        this._startTime = now;
      }
      this._time = this.delay + this.duration * this.iterations;
      this._applyEnd();
      this._finish();
      return;
    }
    if (this.playState !== "running") return;
    if (this._lastNow == null) {
      this._lastNow = now;
      this._startTime = now;
    }
    const delta = now - this._lastNow;
    this._lastNow = now;
    this._time += delta * this.playbackRate;
    const activeDuration = this.duration * this.iterations;
    if (activeDuration <= 0 || !Number.isFinite(activeDuration)) {
      if (activeDuration <= 0) this._finish();
      return;
    }
    const local = this._time - this.delay;
    if (local >= 0) this._animationStart(local);
    if (local >= activeDuration) {
      this._applyEnd();
      this._finish();
      return;
    }
    if (local < 0) {
      if (this.fill === "backwards" || this.fill === "both") this._render(0);
      else this._clear();
      return;
    }
    this._renderAt(local);
  }
  _renderAt(local) {
    let progress = local % this.duration / this.duration;
    const iteration = Math.floor(local / this.duration);
    if (iteration > this._lastIteration) {
      this._lastIteration = iteration;
      this._animationEvent("animationiteration", iteration * this.duration);
    }
    const direction = this.direction;
    if (direction === "reverse" || direction === "alternate" && iteration % 2 === 1 || direction === "alternate-reverse" && iteration % 2 === 0) {
      progress = 1 - progress;
    }
    this._render(this.easing(progress));
  }
  _finalProgress() {
    const direction = this.direction;
    const even = Math.floor(this.iterations) % 2 === 0;
    if (direction === "reverse") return 0;
    if (direction === "alternate") return even ? 0 : 1;
    if (direction === "alternate-reverse") return even ? 1 : 0;
    return 1;
  }
  _applyEnd() {
    const active = this.duration * this.iterations;
    this._animationStart(Number.isFinite(active) ? active : 0);
    if (this.fill === "forwards" || this.fill === "both") {
      this._render(this.easing(this._finalProgress()));
    } else {
      this._clear();
    }
  }
  _render(progress) {
    const style = {};
    for (const [key, points] of Object.entries(this.tracks)) {
      if (!points.length) continue;
      if (points.length === 1) {
        style[key] = points[0].value;
        continue;
      }
      let index = 0;
      while (index < points.length - 2 && progress > points[index + 1].offset) index++;
      const from = points[index];
      const to = points[index + 1];
      const span = to.offset - from.offset;
      const t = span > 0 ? Math.min(1, Math.max(0, (progress - from.offset) / span)) : 0;
      if (key === "opacity") style.opacity = lerpNumber(from.value, to.value, t);
      else if (key === "transform") style.transform = interpolateTransform(from.value, to.value, t);
      else if (key === "boxShadow") style.boxShadow = interpolateBoxShadow(from.value, to.value, t);
      else if (key === "filter") style.filter = interpolateFilter(from.value, to.value, t);
      else if (key === "clipPath") style.clipPath = interpolateClipPath(from.value, to.value, t);
      else if (COLOR_PROPS.has(key)) style[key] = interpolateColor(from.value, to.value, t);
      else if (LENGTH_ANIM_PROPS.has(key)) style[key] = interpolateValue(from.value, to.value, t);
      else style[key] = t >= 1 ? to.value : from.value;
    }
    this._style = style;
    this._applied = true;
    recomputeOverlay(this.node);
  }
  _clear() {
    this._style = null;
    this._applied = false;
    recomputeOverlay(this.node);
  }
  _finish() {
    if (this.playState === "finished" || this._cancelled) return;
    this.playState = "finished";
    ACTIVE.delete(this);
    if (!this._started) this._animationStart(this._time - this.delay);
    const elapsed = this._time - this.delay;
    this._animationEvent("animationend", Number.isFinite(elapsed) ? elapsed : 0);
    if (this._resolveFinished) this._resolveFinished();
    const handler = this.onfinish;
    if (typeof handler === "function") {
      handler.call(this, { type: "finish", target: this, currentTime: this._time });
    }
    this._emit("finish");
  }
  play() {
    if (this._cancelled) return;
    if (this.playState === "finished") {
      this._time = 0;
      this._startTime = null;
      this._started = false;
      this._lastIteration = 0;
      this._clear();
      register(this.node, this);
    }
    this.playState = "running";
    this._lastNow = null;
    if (!ACTIVE.has(this)) ACTIVE.add(this);
  }
  pause() {
    if (this._cancelled || this.playState !== "running") return;
    this.playState = "paused";
    this._lastNow = null;
    ACTIVE.delete(this);
  }
  finish() {
    if (this._cancelled || this.playState === "finished") return;
    if (Number.isFinite(this.iterations)) {
      this._time = this.delay + this.duration * this.iterations;
    }
    this._applyEnd();
    this._finish();
  }
  cancel() {
    if (this._cancelled) return;
    this._cancelled = true;
    this.playState = "idle";
    this._clear();
    unregister(this.node, this);
    if (this._resolveFinished) this._resolveFinished();
    const handler = this.oncancel;
    if (typeof handler === "function") {
      handler.call(this, { type: "cancel", target: this });
    }
    this._emit("cancel");
  }
  reverse() {
    if (this._cancelled) return;
    this.playbackRate = -this.playbackRate;
    this.play();
  }
  commitStyles() {
  }
  updatePlaybackRate(rate) {
    const value = Number(rate);
    if (Number.isFinite(value) && value !== 0) this.playbackRate = value;
  }
  addEventListener(type, handler) {
    if (typeof handler !== "function") return;
    const key = String(type);
    if (!this._listeners.has(key)) this._listeners.set(key, /* @__PURE__ */ new Set());
    this._listeners.get(key).add(handler);
  }
  removeEventListener(type, handler) {
    const handlers = this._listeners.get(String(type));
    if (handlers) handlers.delete(handler);
  }
  dispatchEvent(event) {
    const type = event && event.type;
    if (type) this._emit(type, event);
    return true;
  }
  _emit(type, source) {
    const handlers = this._listeners.get(String(type));
    if (!handlers) return;
    for (const handler of [...handlers]) {
      handler.call(this, source || { type, target: this });
    }
  }
};
function createAnimation(node, keyframes, options = {}) {
  const opts = typeof options === "number" ? { duration: options } : options || {};
  const animation = new Animation(node, normalizeKeyframes(keyframes), opts);
  if (!animation.pseudoElement && node && node._pseudo) animation.pseudoElement = String(node._pseudo);
  if (opts.immediate && !animation._instant && animation.playState === "running") {
    animation.seek(-animation.delay);
  }
  return animation;
}
function tickAnimations(now) {
  const timestamp = Number.isFinite(now) ? now : typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
  for (const animation of [...ACTIVE]) animation.tick(timestamp);
  return ACTIVE.size;
}

// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/ui/tree.js
var IDENTITY_MATRIX = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
var PAINT_SOURCES = /* @__PURE__ */ new Set();
var MUTATION_EPOCH = 0;
function mutationEpoch() {
  return MUTATION_EPOCH;
}
var DIRTY_AGGREGATE_ROOTS = /* @__PURE__ */ new Set();
var TREE_MUTATION_RECORDS = [];
var TREE_MUTATION_LIMIT = 4096;
var TREE_MUTATION_KIND_CODE = { text: 1, style: 2, structure: 3, viewport: 4 };
var TREE_MUTATION_SEQ = 0;
var TREE_MUTATION_FRAME = 0;
var TREE_MUTATION_OVERFLOW = false;
var TREE_MUTATION_METRICS_REV = 0;
var TREE_MUTATION_VIEWPORT_GEN = 0;
var TREE_MUTATION_SUSPEND = 0;
var TREE_MUTATION_F32 = new Float32Array(1);
var TREE_MUTATION_U32 = new Uint32Array(TREE_MUTATION_F32.buffer);
function treeMutationBitsOfF32(value) {
  const n = Number(value);
  TREE_MUTATION_F32[0] = Number.isFinite(n) ? n : 0;
  return TREE_MUTATION_U32[0];
}
function treeMutationDisabled() {
  return globalThis.__typoraDisableTreeMutationObserver === true;
}
function observerOverflowFixDisabled() {
  return globalThis.__typoraDisableObserverOverflowFix === true;
}
function treeMutationRefConnectedToDocument(ref) {
  let top = ref || null;
  let guard = 0;
  while (top && top.parentElement && guard++ < 1e5) top = top.parentElement;
  return !!(top && top._ownerDocument);
}
function treeMutationRecordDetached(record) {
  for (const ref of [record.node, record.parent, record.child]) {
    if (ref && treeMutationRefConnectedToDocument(ref)) return false;
  }
  return true;
}
function topTreeRootOf(node) {
  let top = node || null;
  let guard = 0;
  while (top && top.parentElement && guard++ < 1e5) top = top.parentElement;
  return top;
}
function recordInternalField(record, name, value) {
  Object.defineProperty(record, name, { value, enumerable: false, configurable: true, writable: true });
}
function pushTreeMutation(kind, node, details = {}) {
  if (treeMutationDisabled()) return null;
  if (TREE_MUTATION_SUSPEND > 0) return null;
  const kindCode = TREE_MUTATION_KIND_CODE[kind];
  if (!kindCode) return null;
  if (TREE_MUTATION_OVERFLOW || TREE_MUTATION_RECORDS.length >= TREE_MUTATION_LIMIT) {
    TREE_MUTATION_OVERFLOW = true;
    return null;
  }
  const primary = details.node || details.parent || details.child || node || null;
  const idTarget = primary && Number.isInteger(primary._nodeId) ? primary : primary && primary.nodeType === 3 && primary.parentElement ? primary.parentElement : null;
  const record = {
    seq: ++TREE_MUTATION_SEQ,
    kind,
    kindName: kind.charAt(0).toUpperCase() + kind.slice(1),
    kindCode,
    nodeId: idTarget && Number.isInteger(idTarget._nodeId) ? idTarget._nodeId : null
  };
  if (details.nodeId != null) record.nodeId = details.nodeId;
  if (details.op != null) record.op = details.op;
  if (details.orderIndex != null) record.orderIndex = details.orderIndex;
  if (details.parentId !== void 0) record.parentId = details.parentId;
  if (details.childId !== void 0) record.childId = details.childId;
  if (details.parent && Number.isInteger(details.parent._nodeId)) record.parentId = details.parent._nodeId;
  if (details.child && Number.isInteger(details.child._nodeId)) record.childId = details.child._nodeId;
  if (details.scope != null) record.scope = details.scope;
  if (details.property != null && details.property !== "") record.property = String(details.property);
  if (details.width != null) record.width = details.width;
  if (details.height != null) record.height = details.height;
  if (details.dpr != null) record.dpr = details.dpr;
  if (details.widthBits != null) record.widthBits = details.widthBits;
  if (details.heightBits != null) record.heightBits = details.heightBits;
  if (details.dprBits != null) record.dprBits = details.dprBits;
  if (details.viewportGen != null) record.viewportGen = details.viewportGen;
  const anchor = details.node || details.parent || details.child || node || null;
  recordInternalField(record, "node", details.node || node || null);
  recordInternalField(record, "parent", details.parent || null);
  recordInternalField(record, "child", details.child || null);
  recordInternalField(record, "topAtRecord", topTreeRootOf(anchor));
  TREE_MUTATION_RECORDS.push(record);
  return record;
}
function nodeUnderRoot(node, root) {
  let cursor = node || null;
  let guard = 0;
  while (cursor && guard++ < 1e5) {
    if (cursor === root) return true;
    cursor = cursor.parentElement || null;
  }
  return false;
}
function recordBelongsToRoot(record, root) {
  if (!root) return true;
  if (record.kind === "viewport") return true;
  for (const ref of [record.node, record.parent, record.child]) {
    if (ref && nodeUnderRoot(ref, root)) return true;
  }
  const top = record.topAtRecord;
  if (top && (top === root || nodeUnderRoot(root, top))) return true;
  return false;
}
function recordStyleScopeForProperty(key) {
  const name = String(key || "");
  if (!name) return "self";
  if (name.startsWith("--")) return "subtree";
  if (INHERITED_PROPS.has(name)) return "subtree";
  return "self";
}
function stylePropertyNeedsKernelLayout(key) {
  const name = String(key || "");
  if (!name) return true;
  if (name.startsWith("--")) return true;
  if (ACTIVE_LAYOUT_PROPS.has(name)) return true;
  return name === "font" || name === "transform" || name === "content" || name === "visibility";
}
var CSS_VAR_REF_RE = /var\(\s*(--[A-Za-z0-9_-]+)/g;
var TRANSFORM_FUNCTION_RE = /^(?:matrix|matrix3d|translate|translate3d|translateX|translateY|translateZ|scale|scale3d|scaleX|scaleY|scaleZ|rotate|rotate3d|rotateX|rotateY|rotateZ|skew|skewX|skewY|perspective)\(/i;
var KERNEL_LAYOUT_VARS = /* @__PURE__ */ new Set();
var CSS_VAR_REF_EDGES = /* @__PURE__ */ new Map();
function cssVarRefsOf(value) {
  if (typeof value !== "string" || !value.includes("var(")) return [];
  const refs = [];
  CSS_VAR_REF_RE.lastIndex = 0;
  let match;
  while (match = CSS_VAR_REF_RE.exec(value)) {
    if (!refs.includes(match[1])) refs.push(match[1]);
  }
  return refs;
}
function addCssVarRefEdges(name, value) {
  const refs = cssVarRefsOf(value);
  if (!refs.length) return;
  const key = String(name);
  const existing = CSS_VAR_REF_EDGES.get(key) || [];
  for (const ref of refs) if (!existing.includes(ref)) existing.push(ref);
  CSS_VAR_REF_EDGES.set(key, existing);
}
function cssVarConsumerAffectsKernelLayout(property, value) {
  const key = stylePropKey(String(property));
  if (key === "transform") {
    return !TRANSFORM_FUNCTION_RE.test(String(value == null ? "" : value).trim());
  }
  if (RUNTIME_SHORTHAND_KEYS.has(key)) return true;
  return stylePropertyNeedsKernelLayout(key);
}
function markKernelLayoutVar(name, target = KERNEL_LAYOUT_VARS) {
  const queue = [String(name)];
  while (queue.length) {
    const current = queue.pop();
    if (!current || target.has(current)) continue;
    target.add(current);
    const refs = CSS_VAR_REF_EDGES.get(current);
    if (refs) {
      for (const ref of refs) if (!target.has(ref)) queue.push(ref);
    }
  }
}
function refreshLayoutVarDependencies() {
  const next = /* @__PURE__ */ new Set();
  const scanStyle = (style) => {
    if (!style || typeof style !== "object") return;
    for (const key of Object.keys(style)) {
      const value = style[key];
      if (String(key).startsWith("--")) {
        addCssVarRefEdges(key, value);
        continue;
      }
      if (typeof value !== "string" || !value.includes("var(")) continue;
      if (!cssVarConsumerAffectsKernelLayout(key, value)) continue;
      for (const ref of cssVarRefsOf(value)) markKernelLayoutVar(ref, next);
    }
  };
  for (const rule of ACTIVE_RULES) {
    if (!rule) continue;
    scanStyle(rule.style);
    scanStyle(rule.vars);
  }
  for (const rule of ACTIVE_PSEUDO_RULES) {
    if (!rule) continue;
    scanStyle(rule.style);
    scanStyle(rule.vars);
    if (rule.content != null) {
      const text = typeof rule.content === "string" ? rule.content : rule.content && typeof rule.content.value === "string" ? rule.content.value : "";
      for (const ref of cssVarRefsOf(text)) markKernelLayoutVar(ref, next);
    }
  }
  scanStyle(ACTIVE_VAR_DEFAULTS);
  KERNEL_LAYOUT_VARS.clear();
  for (const name of next) KERNEL_LAYOUT_VARS.add(name);
}
function noteInlineCssVarUsage(property, value) {
  if (typeof value !== "string" || !value.includes("var(")) return;
  const key = stylePropKey(String(property));
  if (key.startsWith("--")) {
    addCssVarRefEdges(key, value);
    if (KERNEL_LAYOUT_VARS.has(key)) {
      for (const ref of cssVarRefsOf(value)) markKernelLayoutVar(ref);
    }
    return;
  }
  if (!cssVarConsumerAffectsKernelLayout(key, value)) return;
  for (const ref of cssVarRefsOf(value)) markKernelLayoutVar(ref);
}
function recordStyleMutation(node, property, scope = null) {
  if (!node || treeMutationDisabled()) return null;
  const key = property == null ? "" : String(property);
  if (scope == null && key) {
    if (key.startsWith("--")) {
      if (!KERNEL_LAYOUT_VARS.has(key)) return null;
    } else if (!stylePropertyNeedsKernelLayout(key)) {
      return null;
    }
  }
  const resolvedScope = scope || recordStyleScopeForProperty(key);
  const record = pushTreeMutation("style", node, { scope: resolvedScope, property: key });
  if (record) node._pendingAutoStyleSkip = true;
  return record;
}
function recordTextMutation(node) {
  notePseudoTextMutation(node);
  if (!node || treeMutationDisabled()) return null;
  const record = pushTreeMutation("text", node, { scope: "self" });
  if (record) node._pendingAutoStyleSkip = true;
  return record;
}
function recordStructureMutation(parent, child, op, orderIndex = null) {
  notePseudoStructureMutation(parent, child, op);
  if (!parent || treeMutationDisabled()) return null;
  const record = pushTreeMutation("structure", parent, { parent, child, op, orderIndex });
  if (record && child && op !== "remove") child._pendingAutoStyleSkip = true;
  return record;
}
function bumpMetricsRev(rev) {
  const number = Number(rev);
  if (!Number.isFinite(number) || number < 0) return TREE_MUTATION_METRICS_REV;
  TREE_MUTATION_METRICS_REV = Math.trunc(number) >>> 0;
  return TREE_MUTATION_METRICS_REV;
}
function peekMetricsRev() {
  return TREE_MUTATION_METRICS_REV;
}
function getMetricsRev() {
  return TREE_MUTATION_METRICS_REV;
}
function recordViewportInvalidation(width, height, dpr = 1) {
  invalidatePseudoSyncAll();
  if (treeMutationDisabled()) return null;
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  const rawDpr = Number(dpr);
  const normalizedDpr = Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1;
  TREE_MUTATION_VIEWPORT_GEN += 1;
  return pushTreeMutation("viewport", null, {
    width: w,
    height: h,
    dpr: normalizedDpr,
    widthBits: treeMutationBitsOfF32(w),
    heightBits: treeMutationBitsOfF32(h),
    dprBits: treeMutationBitsOfF32(normalizedDpr),
    viewportGen: TREE_MUTATION_VIEWPORT_GEN
  });
}
function takeInvalidations(root = null) {
  const taken = [];
  const remaining = [];
  for (const record of TREE_MUTATION_RECORDS) {
    if (!root || recordBelongsToRoot(record, root)) {
      taken.push(record);
      continue;
    }
    if (record.topAtRecord == null) continue;
    if (!observerOverflowFixDisabled() && treeMutationRecordDetached(record)) continue;
    remaining.push(record);
  }
  TREE_MUTATION_RECORDS.length = 0;
  for (const record of remaining) TREE_MUTATION_RECORDS.push(record);
  for (const record of taken) {
    for (const ref of [record.node, record.child, record.parent]) {
      if (ref) ref._pendingAutoStyleSkip = false;
    }
  }
  const overflow = TREE_MUTATION_OVERFLOW;
  if (root || !remaining.length) TREE_MUTATION_OVERFLOW = false;
  const batch = taken;
  Object.defineProperties(batch, {
    records: { value: batch, enumerable: false, configurable: true },
    overflow: { value: overflow, enumerable: false, configurable: true },
    frameId: { value: ++TREE_MUTATION_FRAME, enumerable: false, configurable: true },
    metricsRev: { value: TREE_MUTATION_METRICS_REV, enumerable: false, configurable: true },
    viewportGen: { value: TREE_MUTATION_VIEWPORT_GEN, enumerable: false, configurable: true },
    pending: { value: remaining.length, enumerable: false, configurable: true }
  });
  return batch;
}
function peekInvalidations(root = null) {
  const out = [];
  for (const record of TREE_MUTATION_RECORDS) {
    if (!root || recordBelongsToRoot(record, root)) out.push(record);
  }
  return out;
}
function pendingInvalidationCount(root = null) {
  let count = 0;
  for (const record of TREE_MUTATION_RECORDS) {
    if (!root || recordBelongsToRoot(record, root)) count += 1;
  }
  return count;
}
function nodeIdOf(node) {
  return node && Number.isInteger(node._nodeId) ? node._nodeId : 0;
}
var TreeMutationObserver = {
  takeInvalidations,
  peekInvalidations,
  pendingCount: pendingInvalidationCount,
  pendingInvalidationCount,
  nodeIdOf,
  recordViewport: recordViewportInvalidation,
  bumpMetricsRev,
  peekMetricsRev,
  getMetricsRev,
  get metricsRev() {
    return TREE_MUTATION_METRICS_REV;
  },
  get pending() {
    return TREE_MUTATION_RECORDS.length;
  },
  get overflow() {
    return TREE_MUTATION_OVERFLOW;
  },
  reset() {
    TREE_MUTATION_RECORDS.length = 0;
    TREE_MUTATION_OVERFLOW = false;
  }
};
var QUERY_CACHE_VERSION = 0;
var QUERY_CACHE = /* @__PURE__ */ new WeakMap();
var SIMPLE_SELECTOR_CACHE = /* @__PURE__ */ new Map();
var SIMPLE_COMPOUND_RE = /^(?:[a-zA-Z*][A-Za-z0-9_-]*)?(?:[#.][A-Za-z_][A-Za-z0-9_-]*)*$/;
function invalidateSelectorCache() {
  QUERY_CACHE_VERSION += 1;
}
function computeSimpleSelector(text) {
  if (!text) return false;
  if (/[^A-Za-z0-9_#.\->\s]/.test(text)) return false;
  const tokens = text.replace(/\s*>\s*/g, " > ").trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === ">") {
      if (i === 0 || i === tokens.length - 1 || tokens[i - 1] === ">") return false;
      continue;
    }
    if (!SIMPLE_COMPOUND_RE.test(token)) return false;
  }
  return true;
}
function isSimpleCachedSelector(selector) {
  if (globalThis.__typoraDisableSimpleSelectorCache === true) return false;
  const text = String(selector).trim();
  let cached = SIMPLE_SELECTOR_CACHE.get(text);
  if (cached === void 0) {
    cached = computeSimpleSelector(text);
    if (SIMPLE_SELECTOR_CACHE.size >= 1024) SIMPLE_SELECTOR_CACHE.clear();
    SIMPLE_SELECTOR_CACHE.set(text, cached);
  }
  return cached;
}
function scanSimpleSelector(scope, text, firstOnly) {
  const probe = globalThis.__typoraQueryProbe;
  let entry = QUERY_CACHE.get(scope);
  if (!entry || entry.version !== QUERY_CACHE_VERSION) {
    entry = { version: QUERY_CACHE_VERSION, selectors: /* @__PURE__ */ new Map() };
    QUERY_CACHE.set(scope, entry);
  }
  const cached = entry.selectors.get(text);
  if (cached) {
    if (probe) probe.cacheHits = (probe.cacheHits || 0) + 1;
    return firstOnly ? cached[0] || null : cached.slice();
  }
  if (probe) {
    probe.cacheMisses = (probe.cacheMisses || 0) + 1;
    probe.scanCalls = (probe.scanCalls || 0) + 1;
  }
  const found = [];
  const visit = (node) => {
    for (const child of node._children) {
      if (probe) probe.scanNodes = (probe.scanNodes || 0) + 1;
      if (matches(child, text)) found.push(child);
      visit(child);
    }
  };
  visit(scope);
  if (entry.selectors.size >= 512) entry.selectors.clear();
  entry.selectors.set(text, found);
  return firstOnly ? found[0] || null : found.slice();
}
function takePaintSources() {
  if (!PAINT_SOURCES.size) return [];
  const list = Array.from(PAINT_SOURCES);
  PAINT_SOURCES.clear();
  return list;
}
function peekPaintSources() {
  return PAINT_SOURCES.size ? Array.from(PAINT_SOURCES) : [];
}
function clearDirtyNodes(sources, root) {
  if (!root) return false;
  if ((!sources || !sources.length) && !DIRTY_AGGREGATE_ROOTS.size) return false;
  const seen = /* @__PURE__ */ new Set();
  const clearPath = (node) => {
    for (let cursor = node; cursor; cursor = cursor.parentElement) {
      if (seen.has(cursor)) break;
      seen.add(cursor);
      if (cursor.dirty) {
        cursor.dirty.layout = false;
        cursor.dirty.paint = false;
      }
      cursor._paintSource = false;
      cursor._styleSource = false;
      cursor._paintTextSource = false;
      cursor._styleAffectedSource = false;
      if (cursor === root) break;
    }
  };
  for (const node of sources || []) clearPath(node);
  for (const node of DIRTY_AGGREGATE_ROOTS) clearPath(node);
  DIRTY_AGGREGATE_ROOTS.clear();
  clearPath(root);
  return true;
}
function multiplyMatrix(left, right) {
  return {
    a: left.a * right.a + left.c * right.b,
    b: left.b * right.a + left.d * right.b,
    c: left.a * right.c + left.c * right.d,
    d: left.b * right.c + left.d * right.d,
    e: left.a * right.e + left.c * right.f + left.e,
    f: left.b * right.e + left.d * right.f + left.f
  };
}
function anchorMatrix(matrix, x, y, originX, originY) {
  const ax = x + originX;
  const ay = y + originY;
  return {
    a: matrix.a,
    b: matrix.b,
    c: matrix.c,
    d: matrix.d,
    e: matrix.e + ax - (matrix.a * ax + matrix.c * ay),
    f: matrix.f + ay - (matrix.b * ax + matrix.d * ay)
  };
}
function visualRectOf(node) {
  if (!node) return null;
  const { x, y, w, h } = node.layout || {};
  const px0 = x || 0;
  const py0 = y || 0;
  const pw = w || 0;
  const ph = h || 0;
  const chain = [];
  for (let current = node; current; current = current.parentElement) chain.unshift(current);
  const top = chain[0] || node;
  const rootFontSize = rootFontSizeOf(node);
  const mediaViewport = mediaViewportOf();
  const viewportWidth = mediaViewport.width || Number(top.layout && top.layout.w) || 0;
  const viewportHeight = mediaViewport.height || Number(top.layout && top.layout.h) || 0;
  let matrix = IDENTITY_MATRIX;
  for (const current of chain) {
    const layout2 = current.layout || {};
    const style = layoutStyleOf(current);
    const local = transformMatrix(style, layout2.w, layout2.h, {
      fontSize: resolvedFontPxOf(current),
      rootFontSize,
      viewportWidth,
      viewportHeight
    });
    if (local) {
      const origin = transformOrigin(style, layout2.w, layout2.h);
      matrix = multiplyMatrix(
        matrix,
        anchorMatrix(local, layout2.x || 0, layout2.y || 0, origin.x, origin.y)
      );
    }
    if (current !== node && isScrollContainer(style)) {
      const scrollLeft = Number(current.data && current.data.scrollLeft) || 0;
      const scrollTop = Number(current.data && current.data.scrollTop) || 0;
      if (scrollLeft || scrollTop) {
        matrix = multiplyMatrix(matrix, { a: 1, b: 0, c: 0, d: 1, e: -scrollLeft, f: -scrollTop });
      }
    }
    const sticky = stickyTranslationOf(current);
    if (sticky.x || sticky.y) {
      matrix = multiplyMatrix(matrix, { a: 1, b: 0, c: 0, d: 1, e: sticky.x, f: sticky.y });
    }
  }
  if (matrix === IDENTITY_MATRIX) {
    return {
      x: px0,
      y: py0,
      left: px0,
      top: py0,
      width: pw,
      height: ph,
      right: px0 + pw,
      bottom: py0 + ph
    };
  }
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [cx, cy] of [[0, 0], [pw, 0], [pw, ph], [0, ph]]) {
    const tx = px0 + cx;
    const ty = py0 + cy;
    const wx = matrix.a * tx + matrix.c * ty + matrix.e;
    const wy = matrix.b * tx + matrix.d * ty + matrix.f;
    x0 = Math.min(x0, wx);
    y0 = Math.min(y0, wy);
    x1 = Math.max(x1, wx);
    y1 = Math.max(y1, wy);
  }
  return { x: x0, y: y0, left: x0, top: y0, width: x1 - x0, height: y1 - y0, right: x1, bottom: y1 };
}
var kebabToCamel = (key) => String(key).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
var stylePropKey = (prop) => {
  const s = String(prop);
  return s.startsWith("--") ? s : kebabToCamel(s);
};
var camelToKebab = (key) => String(key).replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
var LEGACY_LAYOUT_PROPS = /* @__PURE__ */ new Set([
  "width",
  "height",
  "minWidth",
  "maxWidth",
  "minHeight",
  "maxHeight",
  "padding",
  "paddingLeft",
  "paddingRight",
  "paddingTop",
  "paddingBottom",
  "margin",
  "marginLeft",
  "marginRight",
  "marginTop",
  "marginBottom",
  "display",
  "position",
  "left",
  "top",
  "right",
  "bottom",
  "flex",
  "flexGrow",
  "flexShrink",
  "flexDirection",
  "alignItems",
  "justifyContent",
  "gap",
  "hidden",
  "overflow",
  "zIndex"
]);
var LAYOUT_PROPS = /* @__PURE__ */ new Set([
  ...LEGACY_LAYOUT_PROPS,
  // 文字度量 / 换行 / 对齐
  "fontSize",
  "fontFamily",
  "fontWeight",
  "fontStyle",
  "fontStretch",
  "lineHeight",
  "letterSpacing",
  "wordSpacing",
  "fontVariantNumeric",
  "fontFeatureSettings",
  "fontKerning",
  "textTransform",
  "textIndent",
  "textAlign",
  "verticalAlign",
  "whiteSpace",
  "direction",
  "wordBreak",
  "overflowWrap",
  "textOverflow",
  "webkitLineClamp",
  "WebkitLineClamp",
  // flex / grid 对齐与轨道
  "flexBasis",
  "flexWrap",
  "order",
  "alignSelf",
  "alignContent",
  "justifyItems",
  "justifySelf",
  "gridTemplateColumns",
  "gridTemplateRows",
  "gridTemplateAreas",
  "gridAutoColumns",
  "gridAutoRows",
  "gridAutoFlow",
  "gridColumnStart",
  "gridColumnEnd",
  "gridRowStart",
  "gridRowEnd",
  "gridArea",
  "rowGap",
  "columnGap",
  // 盒模型 / 边框 / 列 / 表格 / 包含块
  "boxSizing",
  "aspectRatio",
  "containerType",
  "float",
  "clear",
  "overflowX",
  "overflowY",
  "columns",
  "columnCount",
  "columnWidth",
  "borderWidth",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "borderSpacing",
  "borderCollapse"
]);
var LEGACY_LAYOUT_CLASSIFICATION = typeof globalThis !== "undefined" && globalThis.__typoraDisableLayoutPropClassification === true;
var ACTIVE_LAYOUT_PROPS = LEGACY_LAYOUT_CLASSIFICATION ? LEGACY_LAYOUT_PROPS : LAYOUT_PROPS;
function isLayoutProperty(name) {
  return ACTIVE_LAYOUT_PROPS.has(stylePropKey(String(name)));
}
setAnimationLayoutPropertyCheck(isLayoutProperty);
var INHERITED_PROPS = /* @__PURE__ */ new Set([
  "color",
  "font",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "fontVariantNumeric",
  "fontFeatureSettings",
  "fontKerning",
  "WebkitTextFillColor",
  "lineHeight",
  "letterSpacing",
  "wordSpacing",
  "textAlign",
  "textBaseline",
  "textTransform",
  "textShadow",
  "textStroke",
  "whiteSpace",
  "visibility",
  "direction",
  "cursor",
  "pointerEvents",
  "listStyleType",
  "borderCollapse"
  // (listStyleType inherits: `ul { list-style-type: disc }` reaches every li.)
]);
var COLOR_VALUE_KEYS = /* @__PURE__ */ new Set([
  "color",
  "backgroundColor",
  "background",
  "backgroundImage",
  "borderColor",
  "borderTopColor",
  "borderRightColor",
  "borderBottomColor",
  "borderLeftColor",
  "outlineColor",
  "caretColor",
  "columnRuleColor",
  "textDecorationColor",
  "textEmphasisColor",
  "boxShadow",
  "boxShadowLayers",
  "textShadow",
  "textStroke",
  "WebkitTextStroke"
]);
function containsCurrentColor(value) {
  if (typeof value === "string") return /\bcurrentcolor\b/i.test(value);
  if (Array.isArray(value)) return value.some(containsCurrentColor);
  if (value && typeof value === "object") {
    for (const inner of Object.values(value)) if (containsCurrentColor(inner)) return true;
  }
  return false;
}
var EMPTY_STYLE_VARS = Object.freeze({});
var INITIAL_STYLE = {
  color: "#000",
  fontFamily: DEFAULT_FONT_FAMILY,
  fontSize: 16,
  fontWeight: 400,
  fontStyle: "normal",
  fontVariantNumeric: "normal",
  containerType: "normal",
  containerName: "none",
  fontFeatureSettings: "normal",
  fontKerning: "auto",
  lineHeight: "normal",
  letterSpacing: 0,
  textAlign: "start",
  textBaseline: "alphabetic",
  textTransform: "none",
  whiteSpace: "normal",
  direction: "ltr",
  visibility: "visible",
  pointerEvents: "auto",
  opacity: 1,
  position: "static",
  overflow: "visible",
  zIndex: "auto",
  backgroundColor: "transparent",
  borderRadius: 0,
  borderWidth: 0,
  cursor: "default",
  mixBlendMode: "normal",
  filter: "none",
  clipPath: "none",
  transform: "none",
  borderCollapse: "separate",
  borderSpacing: "0px",
  tableLayout: "auto",
  captionSide: "top"
};
var INLINE_TAGS = /* @__PURE__ */ new Set([
  "a",
  "abbr",
  "acronym",
  "b",
  "bdi",
  "bdo",
  "big",
  "br",
  "cite",
  "code",
  "data",
  "del",
  "dfn",
  "em",
  "font",
  "i",
  "ins",
  "kbd",
  "label",
  "mark",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "small",
  "span",
  "strike",
  "strong",
  "sub",
  "sup",
  "time",
  "tt",
  "u",
  "var",
  "wbr"
]);
var REPLACED_TAGS = /* @__PURE__ */ new Set(["canvas", "img", "svg", "video", "iframe", "object", "embed", "input", "select", "textarea", "progress", "meter"]);
var UA_MARGINS = {
  p: "1em 0",
  h1: ".67em 0",
  h2: ".83em 0",
  h3: "1em 0",
  h4: "1.33em 0",
  h5: "1.67em 0",
  h6: "2.33em 0",
  ul: "1em 0",
  ol: "1em 0",
  dl: "1em 0",
  blockquote: "1em 40px",
  figure: "1em 40px",
  pre: "1em 0",
  hr: ".5em auto"
};
var UA_PADDING = { ul: "40px", ol: "40px", blockquote: "40px", figure: "40px" };
var UA_CONTROL_PADDING = { button: "1px 6px", input: "1px 2px" };
var UA_BOLD = /* @__PURE__ */ new Set(["b", "strong", "th", "h1", "h2", "h3", "h4", "h5", "h6"]);
var UA_MONOSPACE = /* @__PURE__ */ new Set(["code", "kbd", "samp", "tt", "pre"]);
var UA_STYLE_CACHE = /* @__PURE__ */ new Map();
var UA_STYLE_EMPTY = {};
function uaStyleFor(tag, attrs = null) {
  const name = String(tag || "").toLowerCase();
  if (name === "#text") return UA_STYLE_EMPTY;
  const type = attrs && attrs.type ? String(attrs.type).toLowerCase() : "";
  const cacheKey = name + "\0" + type;
  const cached = UA_STYLE_CACHE.get(cacheKey);
  if (cached) return cached;
  const style = {};
  if (UA_MARGINS[name]) style.margin = UA_MARGINS[name];
  if (UA_PADDING[name]) style.paddingLeft = UA_PADDING[name];
  if (name === "ul") style.listStyleType = "disc";
  if (name === "ol") style.listStyleType = "decimal";
  if (name === "input" && (type === "checkbox" || type === "radio")) {
    style.margin = "3px 3px 3px 4px";
  }
  if (UA_CONTROL_PADDING[name]) {
    style.padding = UA_CONTROL_PADDING[name];
    style.boxSizing = "border-box";
  }
  if (name === "button") style.textAlign = "center";
  if (name === "table") style.borderSpacing = "2px";
  if (name === "caption") style.textAlign = "center";
  if (UA_BOLD.has(name)) style.fontWeight = 700;
  if (UA_MONOSPACE.has(name)) style.fontFamily = "monospace";
  UA_STYLE_CACHE.set(cacheKey, style);
  return style;
}
var TABLE_DISPLAY = {
  table: "table",
  thead: "table-row-group",
  tbody: "table-row-group",
  tfoot: "table-row-group",
  tr: "table-row",
  td: "table-cell",
  th: "table-cell",
  caption: "table-caption",
  colgroup: "table-column-group",
  col: "table-column"
};
function defaultDisplay(tag) {
  const name = String(tag || "div").toLowerCase();
  if (name === "#text") return "inline";
  if (TABLE_DISPLAY[name]) return TABLE_DISPLAY[name];
  if (INLINE_TAGS.has(name)) return "inline";
  if (REPLACED_TAGS.has(name)) return "inline-block";
  return "block";
}
var ClassList = class {
  constructor(node) {
    this.node = node;
  }
  add(...names) {
    const next = names.map((name) => String(name || "")).filter((name) => name && !this.node._classes.has(name));
    if (!next.length) return;
    const layout2 = next.some((name) => LAYOUT_CLASSES.has(name));
    for (const name of next) this.node._classes.add(name);
    notePseudoClassChange(this.node, next);
    clearRuleCandidateCache(this.node);
    recordStyleMutation(this.node, "class", STYLE_CHANGE_INVALIDATES_ANCESTORS ? "parent" : "subtree");
    this.node.markDirty("style", { classChange: next });
    if (layout2) this.node.markDirty("layout");
    invalidateSelectorCache();
  }
  remove(...names) {
    const next = names.map((name) => String(name || "")).filter((name) => name && this.node._classes.has(name));
    if (!next.length) return;
    const layout2 = next.some((name) => LAYOUT_CLASSES.has(name));
    for (const name of next) this.node._classes.delete(name);
    notePseudoClassChange(this.node, next);
    clearRuleCandidateCache(this.node);
    recordStyleMutation(this.node, "class", STYLE_CHANGE_INVALIDATES_ANCESTORS ? "parent" : "subtree");
    this.node.markDirty("style", { classChange: next });
    if (layout2) this.node.markDirty("layout");
    invalidateSelectorCache();
  }
  contains(name) {
    return this.node._classes.has(String(name));
  }
  toggle(name, force) {
    const value = String(name);
    const on = force === void 0 ? !this.contains(value) : !!force;
    if (on === this.contains(value)) return on;
    if (on) this.add(value);
    else this.remove(value);
    return on;
  }
  replace(oldName, newName) {
    if (!this.contains(oldName) || this.contains(newName)) return false;
    this.remove(oldName);
    this.add(newName);
    return true;
  }
  item(index) {
    return [...this.node._classes][index] ?? null;
  }
  get length() {
    return this.node._classes.size;
  }
  get value() {
    return [...this.node._classes].join(" ");
  }
  set value(value) {
    const previous = this.node._classes;
    const next = new Set(String(value || "").split(/\s+/).filter(Boolean));
    const changed = [];
    for (const name of previous) if (!next.has(name)) changed.push(name);
    for (const name of next) if (!previous.has(name)) changed.push(name);
    const layout2 = [...previous, ...next].some((name) => LAYOUT_CLASSES.has(String(name)));
    this.node._classes = next;
    notePseudoClassChange(this.node, changed);
    clearRuleCandidateCache(this.node);
    recordStyleMutation(this.node, "class", STYLE_CHANGE_INVALIDATES_ANCESTORS ? "parent" : "subtree");
    this.node.markDirty("style", changed.length ? { classChange: changed } : null);
    if (layout2) this.node.markDirty("layout");
    invalidateSelectorCache();
  }
  toString() {
    return this.value;
  }
  [Symbol.iterator]() {
    return this.node._classes[Symbol.iterator]();
  }
};
var TRANSITION_ANIMATABLE = /* @__PURE__ */ new Set([
  "opacity",
  "transform",
  "color",
  "backgroundColor",
  "borderColor",
  "borderTopColor",
  "borderRightColor",
  "borderBottomColor",
  "borderLeftColor",
  "boxShadow"
]);
function transitionSpecFor(node, key) {
  const computed = node._computed;
  if (!computed) return null;
  const properties = splitCssList(
    computed.transitionProperty != null ? computed.transitionProperty : computed.transition
  );
  if (!properties.length) return null;
  let index = -1;
  for (let i = 0; i < properties.length; i++) {
    const name = String(properties[i]).trim().toLowerCase();
    if (name === "all") {
      if (index < 0) index = i;
      continue;
    }
    if (kebabToCamel(name) === key) {
      index = i;
      break;
    }
  }
  if (index < 0) return null;
  const durations = splitCssList(computed.transitionDuration).map((value) => cssTimeMs(value, 0));
  const delays = splitCssList(computed.transitionDelay).map((value) => cssTimeMs(value, 0));
  const easings = splitCssList(computed.transitionTimingFunction);
  const duration = listAt(durations, index, 0);
  if (!(duration > 0)) return null;
  return { duration, delay: listAt(delays, index, 0), easing: String(listAt(easings, index, "ease")) };
}
function startTransition(node, key, from, to, spec) {
  const list = node._transitions || [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]._transitionKey === key) {
      list[i].cancel();
      list.splice(i, 1);
    }
  }
  const animation = createAnimation(node, [{ [key]: from }, { [key]: to }], {
    duration: spec.duration,
    delay: spec.delay,
    easing: spec.easing,
    fill: "backwards",
    // hold the old value during a positive delay
    immediate: true
  });
  animation._transition = true;
  animation._transitionKey = key;
  list.push(animation);
  node._transitions = list;
}
var Style = class {
  constructor(node) {
    this.node = node;
    this._values = /* @__PURE__ */ Object.create(null);
    return new Proxy(this, {
      get(target, prop) {
        if (typeof prop === "symbol") return target[prop];
        if (prop in target) return target[prop];
        return target._values[prop];
      },
      set(target, prop, value) {
        if (typeof prop === "symbol") {
          target[prop] = value;
          return true;
        }
        const key = stylePropKey(prop);
        if (globalThis.__styleTrace && (key === "width" || key === "height") && String(value) === "10") {
          globalThis.__styleTrace.push(target.node.tagName + "#" + (target.node.id || "") + "." + key + "=" + value + " :: " + String(new Error().stack).split("\n").slice(1, 5).join(" | "));
        }
        if (key === "backgroundImage" || key === "background") {
          target.node._inlineBackground = String(value == null ? "" : value).includes("url(");
        }
        if (globalThis.__typoraDisableStyleNoopSkip !== true && !TRANSITION_ANIMATABLE.has(key) && key in target._values && target._values[key] === value && !(target.node._bootRuleKeys && target.node._bootRuleKeys.has(key))) {
          return true;
        }
        const spec = target.node._computed && TRANSITION_ANIMATABLE.has(key) ? transitionSpecFor(target.node, key) : null;
        const from = spec ? layoutStyleOf(target.node)[key] : void 0;
        target._values[key] = value;
        target.node._bootRuleKeys?.delete(key);
        noteInlineCssVarUsage(key, value);
        recordStyleMutation(target.node, key);
        target.node.markDirty(ACTIVE_LAYOUT_PROPS.has(key) ? "layout" : "paint");
        target.node.invalidateComputed();
        if (spec && from !== void 0 && value !== void 0 && String(from) !== String(value)) {
          startTransition(target.node, key, from, value, spec);
        }
        return true;
      },
      has(target, prop) {
        return prop in target || prop in target._values;
      },
      ownKeys(target) {
        return Reflect.ownKeys(target._values);
      },
      getOwnPropertyDescriptor(target, prop) {
        if (prop in target._values) {
          return { configurable: true, enumerable: true, value: target._values[prop], writable: true };
        }
        return void 0;
      }
    });
  }
  get cssText() {
    return Object.entries(this._values).map(([key, value]) => key.startsWith("--") ? "" + key + ": " + value : camelToKebab(key) + ": " + value).join("; ");
  }
  set cssText(text) {
    for (const part of String(text ?? "").split(";")) {
      const index = part.indexOf(":");
      if (index < 0) continue;
      const key = part.slice(0, index).trim();
      const value = part.slice(index + 1).trim();
      if (key) this[key] = value;
    }
  }
  getPropertyValue(name) {
    return this._values[stylePropKey(name)];
  }
  getPropertyPriority() {
    return "";
  }
  setProperty(name, value) {
    this[stylePropKey(name)] = value;
  }
  removeProperty(name) {
    const key = stylePropKey(name);
    const previous = this._values[key];
    delete this._values[key];
    recordStyleMutation(this.node, key);
    this.node.markDirty(!LEGACY_LAYOUT_CLASSIFICATION && ACTIVE_LAYOUT_PROPS.has(key) ? "layout" : "paint");
    this.node.invalidateComputed();
    return previous ?? "";
  }
  item(index) {
    return Object.values(this._values)[index] ?? "";
  }
  get length() {
    return Object.keys(this._values).length;
  }
  toJSON() {
    return { ...this._values };
  }
};
var VOID_TAGS = /* @__PURE__ */ new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr"
]);
function parseHtmlAttributes(raw) {
  const out = {};
  const re = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while (match = re.exec(raw || "")) {
    const name = match[1];
    if (!name) continue;
    out[name] = match[2] ?? match[3] ?? match[4] ?? "";
  }
  return out;
}
function parseFragment(html) {
  const nodes = [];
  const stack = [];
  const source = String(html ?? "");
  const append = (node) => {
    if (stack.length) stack[stack.length - 1].appendChild(node);
    else nodes.push(node);
  };
  const pushText = (text) => {
    if (!text) return;
    const node = new UINode("#text");
    node.textContent = text;
    append(node);
  };
  let index = 0;
  while (index < source.length) {
    const lt = source.indexOf("<", index);
    if (lt < 0) {
      pushText(source.slice(index));
      break;
    }
    if (lt > index) pushText(source.slice(index, lt));
    if (source.startsWith("<!--", lt)) {
      const end = source.indexOf("-->", lt + 4);
      index = end < 0 ? source.length : end + 3;
      continue;
    }
    if (source.startsWith("<!", lt) || source.startsWith("<?", lt)) {
      const end = source.indexOf(">", lt + 2);
      index = end < 0 ? source.length : end + 1;
      continue;
    }
    if (source[lt + 1] === "/") {
      const end = source.indexOf(">", lt + 2);
      if (end < 0) {
        pushText(source.slice(lt));
        break;
      }
      const name = source.slice(lt + 2, end).trim().toLowerCase();
      for (let at = stack.length - 1; at >= 0; at -= 1) {
        if (String(stack[at].tagName || "").toLowerCase() === name) {
          stack.length = at;
          break;
        }
      }
      index = end + 1;
      continue;
    }
    let cursor = lt + 1;
    let quote = "";
    while (cursor < source.length) {
      const char = source[cursor];
      if (quote) {
        if (char === quote) quote = "";
      } else if (char === '"' || char === "'") quote = char;
      else if (char === ">") break;
      cursor += 1;
    }
    if (cursor >= source.length) {
      pushText(source.slice(lt));
      break;
    }
    let inner = source.slice(lt + 1, cursor);
    let selfClosing = false;
    if (/\/\s*$/.test(inner)) {
      selfClosing = true;
      inner = inner.slice(0, inner.lastIndexOf("/"));
    }
    const nameMatch = /^\s*([A-Za-z][\w:-]*)/.exec(inner);
    if (!nameMatch) {
      pushText(source.slice(lt, cursor + 1));
      index = cursor + 1;
      continue;
    }
    const tag = nameMatch[1];
    const parsed = parseHtmlAttributes(inner.slice(nameMatch[0].length));
    const node = new UINode(tag);
    if (parsed.id) node.id = parsed.id;
    if (parsed.class) node.className = parsed.class;
    if (parsed.style) {
      for (const decl of String(parsed.style).split(";")) {
        const colon = decl.indexOf(":");
        if (colon < 0) continue;
        const key = decl.slice(0, colon).trim();
        const value = decl.slice(colon + 1).trim();
        if (key && value) node.style[stylePropKey(key)] = value;
      }
    }
    if (parsed.src) node.src = parsed.src;
    for (const [key, value] of Object.entries(parsed)) {
      if (key === "id" || key === "class" || key === "style" || key === "src") continue;
      node.setAttribute(key, value);
    }
    append(node);
    if (!selfClosing && !VOID_TAGS.has(tag.toLowerCase())) stack.push(node);
    index = cursor + 1;
  }
  return nodes;
}
var compoundCache = /* @__PURE__ */ new Map();
function splitSelectorList2(text) {
  const parts = [];
  let depth2 = 0;
  let quote = "";
  let buffer = "";
  for (const char of String(text)) {
    if (quote) {
      buffer += char;
      if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      buffer += char;
      continue;
    }
    if (char === "(" || char === "[") depth2++;
    else if (char === ")" || char === "]") depth2 = Math.max(0, depth2 - 1);
    if (char === "," && depth2 === 0) {
      parts.push(buffer.trim());
      buffer = "";
      continue;
    }
    buffer += char;
  }
  if (buffer.trim()) parts.push(buffer.trim());
  return parts.filter(Boolean);
}
function parseAttribute(inner) {
  const match = /^\s*([^\s~^$*|=]+)\s*(?:([~^$*|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s]+)))?\s*$/.exec(inner);
  if (!match) return null;
  return { name: match[1], operator: match[2] || null, value: match[3] ?? match[4] ?? match[5] ?? "" };
}
function parseCompound(text) {
  const cached = compoundCache.get(text);
  if (cached) return cached;
  const compound = { tag: "", id: "", classes: [], attributes: [], pseudos: [] };
  let index = 0;
  let ok = true;
  while (index < text.length && ok) {
    const char = text[index];
    if (char === "*") {
      index++;
      continue;
    }
    if (char === "#") {
      const match = /^#([\w-]+)/.exec(text.slice(index));
      if (!match) {
        ok = false;
        break;
      }
      compound.id = match[1];
      index += match[0].length;
      continue;
    }
    if (char === ".") {
      const match = /^\.([\w-]+)/.exec(text.slice(index));
      if (!match) {
        ok = false;
        break;
      }
      compound.classes.push(match[1]);
      index += match[0].length;
      continue;
    }
    if (char === "[") {
      const end = text.indexOf("]", index);
      if (end < 0) {
        ok = false;
        break;
      }
      const attribute = parseAttribute(text.slice(index + 1, end));
      if (!attribute) {
        ok = false;
        break;
      }
      compound.attributes.push(attribute);
      index = end + 1;
      continue;
    }
    if (char === ":") {
      const match = /^::?([\w-]+)(?:\(([^)]*)\))?/.exec(text.slice(index));
      if (!match) {
        ok = false;
        break;
      }
      compound.pseudos.push({ name: match[1].toLowerCase(), args: match[2] == null ? null : match[2].trim(), element: text[index + 1] === ":" });
      index += match[0].length;
      continue;
    }
    const tag = /^[a-zA-Z][\w-]*/.exec(text.slice(index));
    if (!tag) {
      ok = false;
      break;
    }
    compound.tag = tag[0].toLowerCase();
    index += tag[0].length;
  }
  const result = ok ? compound : null;
  if (compoundCache.size < 500) compoundCache.set(text, result);
  return result;
}
function elementIndex(node) {
  const parent = node.parentElement;
  if (!parent) return 1;
  let index = 0;
  for (const child of parent.children) {
    index++;
    if (child === node) return index;
  }
  return 0;
}
function matchNth(args, position) {
  if (position <= 0) return false;
  const text = String(args || "").replace(/\s+/g, "").toLowerCase();
  if (!text) return false;
  if (text === "odd") return position % 2 === 1;
  if (text === "even") return position % 2 === 0;
  const simple = /^([+-]?\d+)$/.exec(text);
  if (simple) return position === parseInt(simple[1], 10);
  const anb = /^([+-]?\d*)n([+-]\d+)?$/.exec(text);
  if (!anb) return false;
  const step = anb[1] === "" || anb[1] === "+" ? 1 : anb[1] === "-" ? -1 : parseInt(anb[1], 10);
  const offset = anb[2] ? parseInt(anb[2], 10) : 0;
  if (step === 0) return position === offset;
  const delta = position - offset;
  return delta % step === 0 && delta / step >= 0;
}
function nextElementSiblingOf(node) {
  const parent = node.parentElement;
  if (!parent) return null;
  const siblings = parent.children;
  const index = siblings.indexOf(node);
  for (let cursor = index + 1; cursor < siblings.length; cursor++) {
    if (siblings[cursor].nodeType === 1) return siblings[cursor];
  }
  return null;
}
function walkDescendants(node, visit) {
  const stack = [...node.children || []];
  while (stack.length) {
    const current = stack.pop();
    if (!current || current.nodeType !== 1) continue;
    if (visit(current)) return true;
    for (const kid of current.children || []) stack.push(kid);
  }
  return false;
}
function matchFromScoped(candidate, parts, index, scope) {
  const part = parts[index];
  if (!part || !matchCompound(candidate, parseCompound(part.text))) return false;
  if (index === 0) return true;
  const withinScope = (el) => {
    for (let n = el; n; n = n.parentElement) if (n === scope) return true;
    return false;
  };
  const relation = part.relation;
  if (relation === ">") {
    const parent = candidate.parentElement;
    return parent && withinScope(parent) ? matchFromScoped(parent, parts, index - 1, scope) : false;
  }
  if (relation === "+") {
    const previous = previousElementSibling(candidate);
    return previous && withinScope(previous) ? matchFromScoped(previous, parts, index - 1, scope) : false;
  }
  if (relation === "~") {
    let previous = previousElementSibling(candidate);
    while (previous && withinScope(previous)) {
      if (matchFromScoped(previous, parts, index - 1, scope)) return true;
      previous = previousElementSibling(previous);
    }
    return false;
  }
  let ancestor = candidate.parentElement;
  while (ancestor && withinScope(ancestor)) {
    if (matchFromScoped(ancestor, parts, index - 1, scope)) return true;
    ancestor = ancestor.parentElement;
  }
  return false;
}
function matchHas(node, args) {
  for (const rawPart of splitSelectorList2(args || "")) {
    let text = String(rawPart || "").trim();
    if (!text) continue;
    let relation = " ";
    if (text.startsWith(">") || text.startsWith("+") || text.startsWith("~")) {
      relation = text[0];
      text = text.slice(1).trim();
    }
    if (!text) continue;
    const parts = tokenizeComplex(text);
    if (!parts.length) continue;
    const anchored = (anchor) => {
      if (!matchCompound(anchor, parseCompound(parts[0].text))) return false;
      if (parts.length === 1) return true;
      if (matchFromScoped(anchor, parts, parts.length - 1, node)) return true;
      return walkDescendants(anchor, (d) => matchFromScoped(d, parts, parts.length - 1, node));
    };
    if (relation === " ") {
      if (walkDescendants(node, (d) => matchFromScoped(d, parts, parts.length - 1, node))) return true;
    } else if (relation === ">") {
      for (const child of node.children || []) if (anchored(child)) return true;
    } else if (relation === "+") {
      const sibling = nextElementSiblingOf(node);
      if (sibling && anchored(sibling)) return true;
    } else if (relation === "~") {
      let sibling = nextElementSiblingOf(node);
      while (sibling) {
        if (anchored(sibling)) return true;
        sibling = nextElementSiblingOf(sibling);
      }
    }
  }
  return false;
}
var focusedNode = null;
var focusInputModality = "keyboard";
var FOCUS_AFFECTS_ANCESTORS = false;
var FOCUS_AFFECTS_LAYOUT = false;
var FOCUS_ANCESTOR_SELECTOR_RE = /:focus-within|:has\([^)]*:(?:focus|focus-visible)/;
var FOCUS_SELECTOR_RE = /:focus(?:-visible|-within)?(?![\w-])/;
var NON_TEXT_INPUT_TYPES = /* @__PURE__ */ new Set([
  "button",
  "submit",
  "reset",
  "checkbox",
  "radio",
  "range",
  "color",
  "file",
  "hidden",
  "image"
]);
function notePointerInput() {
  focusInputModality = "pointer";
}
function noteKeyboardInput() {
  focusInputModality = "keyboard";
}
function focusModalityDisabled() {
  return globalThis.__typoraDisableFocusVisibleModality === true;
}
function isKeyboardTextEntry(node) {
  if (!node || node.nodeType !== 1) return false;
  const tag = String(node.tagName || "").toLowerCase();
  if (tag === "textarea" || tag === "select") return true;
  if (tag === "input") {
    const raw = node.attrs && node.attrs.type != null ? node.attrs.type : node.type;
    const type = String(raw == null ? "text" : raw).trim().toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  const attrs = node.attrs || {};
  const editable = attrs.contenteditable != null ? attrs.contenteditable : attrs.contentEditable;
  if (editable != null && String(editable).toLowerCase() !== "false") return true;
  return String(node.role || "").trim().toLowerCase() === "textbox";
}
function hasFocusWithin(node) {
  if (!node) return false;
  if (node._focused) return true;
  for (let cursor = focusedNode; cursor; cursor = cursor.parentElement) {
    if (cursor === node) return true;
  }
  if (focusedNode) return false;
  for (const child of node._children || []) {
    if (child && child.nodeType === 1 && hasFocusWithin(child)) return true;
  }
  return false;
}
function invalidateFocusStyles(node) {
  if (!node) return;
  notePseudoFocusChange(node);
  recordStyleMutation(node, "focus", FOCUS_AFFECTS_ANCESTORS ? "root" : "subtree");
  node.markDirty("style");
  if (FOCUS_AFFECTS_LAYOUT) node.markDirty("layout");
  if (!FOCUS_AFFECTS_ANCESTORS) return;
  let top = node;
  while (top.parentElement) top = top.parentElement;
  top._computedTouched = true;
  top.invalidateComputed();
  for (let ancestor = node.parentElement; ancestor; ancestor = ancestor.parentElement) {
    ancestor._styleSource = true;
    ancestor._styleAffectedSource = true;
    ancestor._paintSource = true;
    PAINT_SOURCES.add(ancestor);
  }
}
function matchPseudo(node, pseudo) {
  const name = pseudo.name;
  if (name === "hover") return node._classes.has("hover");
  if (name === "active") return node._classes.has("pressed");
  if (name === "focus") return !!node._focused;
  if (name === "focus-visible") return !!node._focused && (focusModalityDisabled() || !!node._focusVisible);
  if (name === "focus-within") return hasFocusWithin(node);
  if (name === "first-child") return elementIndex(node) === 1;
  if (name === "last-child") {
    const parent = node.parentElement;
    if (!parent) return true;
    const elements = parent.children;
    return elements[elements.length - 1] === node;
  }
  if (name === "only-child") {
    const parent = node.parentElement;
    return !parent || parent.children.length === 1;
  }
  if (name === "nth-child") return matchNth(pseudo.args, elementIndex(node));
  if (name === "root") return !node.parentElement;
  if (name === "not") return !splitSelectorList2(pseudo.args || "").some((part) => matches(node, part));
  if (name === "is" || name === "where" || name === "matches") {
    return splitSelectorList2(pseudo.args || "").some((part) => matches(node, part));
  }
  if (name === "has") return matchHas(node, pseudo.args || "");
  if (name === "disabled") return !!(node.attrs && node.attrs.disabled);
  if (name === "enabled") return !(node.attrs && node.attrs.disabled);
  if (name === "checked") {
    return !!(node.attrs && (node.attrs.checked != null && node.attrs.checked !== "false" || node.attrs["aria-checked"] === "true"));
  }
  if (name === "empty") return node.childNodes.length === 0 && !node._text;
  return true;
}
function matchAttribute(node, attribute) {
  const raw = node.getAttribute(attribute.name);
  if (raw == null) return false;
  const value = typeof raw === "string" ? raw : String(raw);
  if (!attribute.operator) return true;
  const expected = attribute.value;
  if (attribute.operator === "=") return value === expected;
  if (attribute.operator === "~=") return value.split(/\s+/).includes(expected);
  if (attribute.operator === "^=") return value.startsWith(expected);
  if (attribute.operator === "$=") return value.endsWith(expected);
  if (attribute.operator === "*=") return value.includes(expected);
  if (attribute.operator === "|=") return value === expected || value.startsWith(expected + "-");
  return false;
}
function matchCompound(node, compound) {
  if (!compound) return false;
  if (compound.tag && String(node.tagName).toLowerCase() !== compound.tag) return false;
  if (compound.id && node.id !== compound.id) return false;
  for (const name of compound.classes) {
    if (!node._classes.has(name)) return false;
  }
  for (const attribute of compound.attributes) {
    if (!matchAttribute(node, attribute)) return false;
  }
  for (const pseudo of compound.pseudos) {
    if (pseudo.element) continue;
    if (!matchPseudo(node, pseudo)) return false;
  }
  return true;
}
var COMPLEX_SELECTOR_CACHE = /* @__PURE__ */ new Map();
function tokenizeComplex(selector) {
  const cached = COMPLEX_SELECTOR_CACHE.get(selector);
  if (cached) return cached;
  const parts = [];
  let buffer = "";
  let depth2 = 0;
  let quote = "";
  let relation = null;
  const push = () => {
    const text = buffer.trim();
    if (text) parts.push({ text, relation: parts.length ? relation || " " : null, compound: parseCompound(text) });
    buffer = "";
    relation = null;
  };
  for (let index = 0; index < selector.length; index++) {
    const char = selector[index];
    if (quote) {
      buffer += char;
      if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      buffer += char;
      continue;
    }
    if (char === "(" || char === "[") {
      depth2++;
      buffer += char;
      continue;
    }
    if (char === ")" || char === "]") {
      depth2 = Math.max(0, depth2 - 1);
      buffer += char;
      continue;
    }
    if (depth2 === 0 && /\s/.test(char)) {
      if (buffer) push();
      continue;
    }
    if (depth2 === 0 && (char === ">" || char === "+" || char === "~")) {
      if (buffer) push();
      if (parts.length) relation = char;
      continue;
    }
    buffer += char;
  }
  if (buffer) push();
  if (COMPLEX_SELECTOR_CACHE.size < 2e3) COMPLEX_SELECTOR_CACHE.set(selector, parts);
  return parts;
}
function previousElementSibling(node) {
  const parent = node.parentElement;
  if (!parent) return null;
  const siblings = parent.children;
  const index = siblings.indexOf(node);
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    if (siblings[cursor].nodeType === 1) return siblings[cursor];
  }
  return null;
}
function matchFrom(node, parts, index) {
  const part = parts[index];
  if (!part) return false;
  if (!matchCompound(node, part.compound)) return false;
  if (index === 0) return true;
  const relation = part.relation;
  if (relation === ">") return node.parentElement ? matchFrom(node.parentElement, parts, index - 1) : false;
  if (relation === "+") {
    const previous = previousElementSibling(node);
    return previous ? matchFrom(previous, parts, index - 1) : false;
  }
  if (relation === "~") {
    let previous = previousElementSibling(node);
    while (previous) {
      if (matchFrom(previous, parts, index - 1)) return true;
      previous = previousElementSibling(previous);
    }
    return false;
  }
  let ancestor = node.parentElement;
  while (ancestor) {
    if (matchFrom(ancestor, parts, index - 1)) return true;
    ancestor = ancestor.parentElement;
  }
  return false;
}
var MATCH_SELECTOR_CACHE = /* @__PURE__ */ new Map();
function matches(node, selector) {
  if (!node || node.nodeType === 3 || node._pseudo) return false;
  const text = typeof selector === "string" ? selector.trim() : String(selector ?? "").trim();
  if (!text) return false;
  if (text.includes("::")) return false;
  let list = MATCH_SELECTOR_CACHE.get(text);
  if (!list) {
    list = splitSelectorList2(text).map((part) => tokenizeComplex(part)).filter((parts) => parts.length);
    if (MATCH_SELECTOR_CACHE.size < 2e3) MATCH_SELECTOR_CACHE.set(text, list);
  }
  for (const parts of list) {
    if (matchFrom(node, parts, parts.length - 1)) return true;
  }
  return false;
}
var activeElementHook = null;
var ACTIVE_RULES = [];
var ACTIVE_RULE_INDEX = { universal: [], byId: /* @__PURE__ */ new Map(), byClass: /* @__PURE__ */ new Map(), byTag: /* @__PURE__ */ new Map() };
var ACTIVE_RULE_POSITIONS = /* @__PURE__ */ new WeakMap();
var MEDIA_VIEWPORT = { width: null, height: null };
var MEDIA_ENV = { reducedMotion: false, colorScheme: "light", pointerCoarse: false, devicePixelRatio: 1 };
var MEDIA_QUERY_CACHE = /* @__PURE__ */ new Map();
var mediaDimension = (value, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
};
function setMediaEnvironment(viewport = {}, env = {}) {
  const width = mediaDimension(viewport.width ?? viewport.windowWidth ?? viewport.screenWidth, MEDIA_VIEWPORT.width);
  const height = mediaDimension(viewport.height ?? viewport.windowHeight ?? viewport.screenHeight, MEDIA_VIEWPORT.height);
  const pointerCoarse = env.pointerCoarse == null ? MEDIA_ENV.pointerCoarse : env.pointerCoarse === true;
  const reducedMotion = env.reducedMotion == null ? MEDIA_ENV.reducedMotion : env.reducedMotion === true;
  const colorScheme = env.colorScheme == null ? MEDIA_ENV.colorScheme : String(env.colorScheme);
  const ratio = Number(env.devicePixelRatio);
  const devicePixelRatio = Number.isFinite(ratio) && ratio > 0 ? ratio : MEDIA_ENV.devicePixelRatio;
  const changed = width !== MEDIA_VIEWPORT.width || height !== MEDIA_VIEWPORT.height || pointerCoarse !== MEDIA_ENV.pointerCoarse || reducedMotion !== MEDIA_ENV.reducedMotion || colorScheme !== MEDIA_ENV.colorScheme || Math.abs(devicePixelRatio - MEDIA_ENV.devicePixelRatio) > 1e-6;
  if (!changed) return false;
  MEDIA_VIEWPORT = { width, height };
  MEDIA_ENV = { reducedMotion, colorScheme, pointerCoarse, devicePixelRatio };
  MEDIA_QUERY_CACHE = /* @__PURE__ */ new Map();
  invalidatePseudoSyncAll();
  return true;
}
function mediaViewportOf() {
  return { width: Number(MEDIA_VIEWPORT.width) || 0, height: Number(MEDIA_VIEWPORT.height) || 0 };
}
var ROOT_FONT_CACHE = /* @__PURE__ */ new WeakMap();
var FONT_PX_CACHE = /* @__PURE__ */ new WeakMap();
function rootFontPxFromRaw(rawFontSize, width, height) {
  const text = String(rawFontSize ?? "").trim();
  if (!text) return 16;
  const simple = /^(-?(?:\d+\.?\d*|\.\d+))(px|rem|em|%)?$/i.exec(text);
  if (simple) {
    const number = Number(simple[1]);
    const unit = (simple[2] || "px").toLowerCase();
    if (Number.isFinite(number) && number > 0) {
      if (unit === "px") return number;
      if (unit === "rem" || unit === "em") return number * 16;
      if (unit === "%") return number / 100 * 16;
    }
  }
  const evaluated = evaluateMath(text, {
    width: width > 0 ? width : null,
    height: height > 0 ? height : null,
    min: width > 0 && height > 0 ? Math.min(width, height) : null,
    max: width > 0 && height > 0 ? Math.max(width, height) : null,
    rootFontSize: 16,
    fontSize: 16
  });
  if (evaluated != null && evaluated > 0) return evaluated;
  const parsed = Number.parseFloat(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 16;
}
function rootFontSizeOf(node) {
  let top = node || null;
  while (top && top.parentElement) top = top.parentElement;
  if (!top) return 16;
  const viewport = mediaViewportOf();
  let raw = top._computed ? top._computed.fontSize : null;
  if (raw == null) {
    try {
      raw = layoutStyleOf(top)?.fontSize;
    } catch {
      raw = null;
    }
  }
  const cached = ROOT_FONT_CACHE.get(top);
  if (cached && cached.raw === raw && cached.width === viewport.width && cached.height === viewport.height) return cached.value;
  const value = rootFontPxFromRaw(raw, viewport.width, viewport.height);
  ROOT_FONT_CACHE.set(top, { raw, width: viewport.width, height: viewport.height, value });
  return value;
}
function fontPxFromStyleText(raw, parentPx, width, height, rootPx) {
  const text = String(raw ?? "").trim();
  if (!text) return parentPx;
  const simple = /^(-?(?:\d+\.?\d*|\.\d+))(px|rem|em|%)?$/i.exec(text);
  if (simple) {
    const number = Number(simple[1]);
    const unit = (simple[2] || "px").toLowerCase();
    if (Number.isFinite(number) && number > 0) {
      if (unit === "px") return number;
      if (unit === "rem") return number * rootPx;
      if (unit === "em") return number * parentPx;
      if (unit === "%") return number / 100 * parentPx;
    }
  }
  const evaluated = evaluateMath(text, {
    width: width > 0 ? width : null,
    height: height > 0 ? height : null,
    min: width > 0 && height > 0 ? Math.min(width, height) : null,
    max: width > 0 && height > 0 ? Math.max(width, height) : null,
    rootFontSize: rootPx > 0 ? rootPx : 16,
    fontSize: parentPx > 0 ? parentPx : 16
  });
  if (evaluated != null && evaluated > 0) return evaluated;
  const parsed = Number.parseFloat(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : parentPx;
}
function resolvedFontPxOf(node) {
  if (!node) return 16;
  const style = layoutStyleOf(node) || {};
  const viewport = mediaViewportOf();
  const width = viewport.width;
  const height = viewport.height;
  const parent = node.parentElement;
  const rootPx = rootFontSizeOf(node);
  const parentPx = parent ? resolvedFontPxOf(parent) : 16;
  const cached = FONT_PX_CACHE.get(node);
  if (cached && cached.style === style && cached.width === width && cached.height === height && cached.rootPx === rootPx && cached.parentPx === parentPx) return cached.value;
  const value = fontPxFromStyleText(style.fontSize, parentPx, width, height, parent ? rootPx : 16);
  FONT_PX_CACHE.set(node, { style, width, height, rootPx, parentPx, value });
  return value;
}
function shorthandFontContext(node) {
  const parent = node && node.parentElement;
  if (!parent) return { rootFontSize: 16, fontSize: 16 };
  return { rootFontSize: rootFontSizeOf(parent), fontSize: resolvedFontPxOf(parent) };
}
function ruleMediaMatches(rule) {
  const media = rule && rule.media;
  if (!media) return true;
  const queries = Array.isArray(media) ? media : [media];
  if (!queries.length) return true;
  const key = queries.join("");
  if (MEDIA_QUERY_CACHE.has(key)) return MEDIA_QUERY_CACHE.get(key);
  const options = {
    viewport: MEDIA_VIEWPORT,
    reducedMotion: MEDIA_ENV.reducedMotion,
    colorScheme: MEDIA_ENV.colorScheme,
    pointerCoarse: MEDIA_ENV.pointerCoarse,
    devicePixelRatio: MEDIA_ENV.devicePixelRatio
  };
  let matched = true;
  for (const query of queries) {
    if (!mediaMatches(query, options)) {
      matched = false;
      break;
    }
  }
  MEDIA_QUERY_CACHE.set(key, matched);
  return matched;
}
function addRuleToIndexBucket(bucket, key, rule) {
  let list = bucket.get(key);
  if (!list) {
    list = [];
    bucket.set(key, list);
  }
  list.push(rule);
}
var ACTIVE_RULES_VERSION = 0;
var RULE_CANDIDATE_CACHE = /* @__PURE__ */ new WeakMap();
function clearRuleCandidateCache(node) {
  if (node) RULE_CANDIDATE_CACHE.delete(node);
}
function refreshActiveRuleIndex() {
  ACTIVE_RULES_VERSION += 1;
  const index = { universal: [], byId: /* @__PURE__ */ new Map(), byClass: /* @__PURE__ */ new Map(), byTag: /* @__PURE__ */ new Map() };
  ACTIVE_RULES.forEach((rule, position) => {
    if (rule) ACTIVE_RULE_POSITIONS.set(rule, position);
  });
  for (const rule of ACTIVE_RULES) {
    if (!rule) continue;
    const parts = splitSelectorList2(String(rule.selector ?? "")).map((part) => tokenizeComplex(part)).filter((part) => part.length > 0);
    if (!parts.length) {
      index.universal.push(rule);
      continue;
    }
    const placements = [];
    let universal = false;
    for (const complex of parts) {
      const compound = parseCompound(complex[complex.length - 1].text);
      if (!compound) {
        universal = true;
        break;
      }
      if (compound.id) placements.push(["id", compound.id]);
      else if (compound.classes.length) placements.push(["class", compound.classes[0]]);
      else if (compound.tag) placements.push(["tag", compound.tag]);
      else {
        universal = true;
        break;
      }
    }
    if (universal) {
      index.universal.push(rule);
      continue;
    }
    const placed = /* @__PURE__ */ new Set();
    for (const [type, key] of placements) {
      const mark = type + "\0" + key;
      if (placed.has(mark)) continue;
      placed.add(mark);
      if (type === "id") addRuleToIndexBucket(index.byId, key, rule);
      else if (type === "class") addRuleToIndexBucket(index.byClass, key, rule);
      else addRuleToIndexBucket(index.byTag, key, rule);
    }
  }
  ACTIVE_RULE_INDEX = index;
}
function pushUniqueCandidateRules(list, seen, out) {
  if (!list) return;
  for (let i = 0; i < list.length; i += 1) {
    const rule = list[i];
    if (!seen.has(rule)) {
      seen.add(rule);
      out.push(rule);
    }
  }
}
function candidateRulesForNode(node) {
  const tag = String(node.tagName || "").toLowerCase();
  const id = node.id || "";
  const classSize = node._classes ? node._classes.size : 0;
  const cached = RULE_CANDIDATE_CACHE.get(node);
  if (cached && cached.version === ACTIVE_RULES_VERSION && cached.id === id && cached.tag === tag && cached.classSize === classSize) {
    return cached.rules;
  }
  const index = ACTIVE_RULE_INDEX;
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  pushUniqueCandidateRules(index.universal, seen, out);
  if (node.id) pushUniqueCandidateRules(index.byId.get(node.id), seen, out);
  if (node._classes && node._classes.size) {
    for (const name of node._classes) pushUniqueCandidateRules(index.byClass.get(name), seen, out);
  }
  if (tag) pushUniqueCandidateRules(index.byTag.get(tag), seen, out);
  if (out.length > 1) out.sort((a, b) => (ACTIVE_RULE_POSITIONS.get(a) ?? 0) - (ACTIVE_RULE_POSITIONS.get(b) ?? 0));
  RULE_CANDIDATE_CACHE.set(node, { version: ACTIVE_RULES_VERSION, id, tag, classSize, rules: out });
  return out;
}
var CONTAINER_SIZES = /* @__PURE__ */ new Map();
function containerQueryLength(value) {
  const text = String(value || "").trim();
  if (text.endsWith("%")) return null;
  const em = /^(-?[\d.]+)(em|rem)$/.exec(text);
  if (em) return Number.parseFloat(em[1]) * 16;
  const n = Number.parseFloat(text);
  return Number.isFinite(n) ? n : null;
}
function containerRuleMatches(node, condition, rules, variables) {
  for (let ancestor = node.parentElement; ancestor; ancestor = ancestor.parentElement) {
    const style = ancestor._computed || resolveComputedStyle(ancestor, rules, variables);
    const type = String(style.containerType || "normal").trim().toLowerCase();
    if (type !== "size" && type !== "inline-size") continue;
    if (condition.name) {
      const names = String(style.containerName || "").trim().split(/\s+/).filter(Boolean);
      if (!names.includes(condition.name)) continue;
    }
    const size = CONTAINER_SIZES.get(ancestor);
    if (!size) return false;
    for (const cond of condition.conditions || []) {
      const limit = containerQueryLength(cond.value);
      if (limit == null) return false;
      if (cond.feature === "min-width") {
        if (!(size.width >= limit)) return false;
      } else if (cond.feature === "max-width") {
        if (!(size.width <= limit)) return false;
      } else if (cond.feature === "width") {
        if (!(size.width === limit)) return false;
      } else if (cond.feature === "min-height") {
        if (type !== "size" || !(size.height >= limit)) return false;
      } else if (cond.feature === "max-height") {
        if (type !== "size" || !(size.height <= limit)) return false;
      } else if (cond.feature === "height") {
        if (type !== "size" || !(size.height === limit)) return false;
      } else return false;
    }
    return true;
  }
  return false;
}
function declaresProperty(node, property) {
  if (!node || node.nodeType !== 1) return false;
  const own = node.style ? node.style[property] : void 0;
  if (own != null && own !== "") return true;
  for (const rule of ACTIVE_RULES) {
    if (rule.media && !ruleMediaMatches(rule)) continue;
    if (!rule.style || rule.style[property] == null || rule.style[property] === "") continue;
    if (matches(node, rule.selector)) return true;
  }
  return false;
}
var ACTIVE_VAR_DEFAULTS = {};
var ACTIVE_VAR_DEFAULTS_COUNT = 0;
var ACTIVE_VAR_DEFAULTS_VERSION = 0;
var VARS_DEFAULTS_VERSION = /* @__PURE__ */ new WeakMap();
function setActiveVariables(vars) {
  ACTIVE_VAR_DEFAULTS = vars && typeof vars === "object" ? { ...vars } : {};
  ACTIVE_VAR_DEFAULTS_COUNT = Object.keys(ACTIVE_VAR_DEFAULTS).length;
  ACTIVE_VAR_DEFAULTS_VERSION += 1;
  refreshLayoutVarDependencies();
  invalidatePseudoSyncAll();
}
function substituteVars(value, vars, depth2 = 0) {
  if (depth2 > 6 || typeof value !== "string" || !value.includes("var(")) return value;
  const next = value.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*(?:\([^()]*\)[^()]*)*))?\)/g, (whole, name, fallback) => {
    const found = vars[name];
    if (found != null) return found;
    return fallback == null ? "" : fallback.trim();
  });
  return next === value ? next : substituteVars(next, vars, depth2 + 1);
}
var RUNTIME_BORDER_SIDES = { borderTop: "Top", borderRight: "Right", borderBottom: "Bottom", borderLeft: "Left" };
var RUNTIME_BORDER_SIDE_NAMES = ["Top", "Right", "Bottom", "Left"];
var RUNTIME_SHORTHAND_KEYS = /* @__PURE__ */ new Set([
  "border",
  ...Object.keys(RUNTIME_BORDER_SIDES),
  "borderWidth",
  "borderColor",
  "borderStyle",
  "padding",
  "margin",
  "inset",
  "gap",
  "gridGap",
  "placeItems",
  "placeContent",
  "placeSelf",
  "flex",
  "flexFlow",
  "gridColumn",
  "gridRow",
  "gridArea",
  "font"
]);
var RUNTIME_CSS_WIDE = /^(inherit|initial|unset|revert|revert-layer)$/i;
var RUNTIME_BOX_SIDES = [["top", "Top"], ["right", "Right"], ["bottom", "Bottom"], ["left", "Left"]];
function applyRuntimeBorder(computed, key, text) {
  const parsed = parseBorderShorthand(text, {});
  const width = parsed.width;
  const color = parsed.color;
  const style = parsed.style;
  const keys = [];
  const set = (name, value) => {
    computed[name] = value;
    keys.push(name);
  };
  if (key === "border") {
    set("borderWidth", width);
    set("borderColor", color);
    set("borderStyle", style);
    for (const side of RUNTIME_BORDER_SIDE_NAMES) {
      set("border" + side + "Width", width);
      set("border" + side + "Color", color);
      set("border" + side + "Style", style);
    }
  } else {
    const side = RUNTIME_BORDER_SIDES[key];
    set("border" + side + "Width", width);
    set("border" + side + "Color", color);
    set("border" + side + "Style", style);
  }
  return keys;
}
function applyRuntimeShorthand(computed, key, text, context = null) {
  const whole = String(text == null ? "" : text).trim();
  if (!whole || RUNTIME_CSS_WIDE.test(whole)) return null;
  if (key === "border" || RUNTIME_BORDER_SIDES[key]) return applyRuntimeBorder(computed, key, whole);
  const keys = [];
  const set = (name, value) => {
    computed[name] = value;
    keys.push(name);
  };
  if (key === "borderColor" || key === "borderWidth" || key === "borderStyle") {
    const suffix = key.slice("border".length);
    const raw = splitTopLevel(whole, " ").filter(Boolean);
    const values = raw.length ? raw : [whole];
    const mapped = [values[0], values[1] ?? values[0], values[2] ?? values[0], values[3] ?? values[1] ?? values[0]];
    const sides = ["Top", "Right", "Bottom", "Left"];
    const pick = suffix === "Width" ? (part) => coerceLength(part, {}) : (part) => part;
    for (let i = 0; i < sides.length; i += 1) set("border" + sides[i] + suffix, pick(mapped[i]));
    set(key, pick(mapped[0]));
    return keys;
  }
  if (key === "padding" || key === "margin") {
    const box = parseBox(whole, coerceLength, {});
    if (!box) return null;
    computed[key] = { top: box.top, right: box.right, bottom: box.bottom, left: box.left };
    keys.push(key);
    for (const [side, name] of RUNTIME_BOX_SIDES) set(key + name, box[side]);
    return keys;
  }
  if (key === "inset") {
    const box = parseBox(whole, coerceLength, {});
    if (!box) return null;
    for (const [side, name] of RUNTIME_BOX_SIDES) set(side, box[side]);
    return keys;
  }
  if (key === "gap" || key === "gridGap") {
    const parts = splitTopLevel(whole, " ").filter(Boolean);
    if (!parts.length) return null;
    set("rowGap", coerceLength(parts[0], {}));
    set("columnGap", coerceLength(parts[1] != null ? parts[1] : parts[0], {}));
    return keys;
  }
  if (key === "placeItems" || key === "placeContent" || key === "placeSelf") {
    const parts = splitTopLevel(whole, " ").filter(Boolean);
    if (!parts.length) return null;
    const first = parts[0];
    const second = parts[1] != null ? parts[1] : first;
    if (key === "placeItems") {
      set("alignItems", first);
      set("justifyItems", second);
    } else if (key === "placeContent") {
      set("alignContent", first);
      set("justifyContent", second);
    } else {
      set("alignSelf", first);
      set("justifySelf", second);
    }
    return keys;
  }
  if (key === "flex") {
    const lower = whole.toLowerCase();
    if (lower === "none" || lower === "auto" || lower === "initial") {
      set("flex", lower);
      set("flexGrow", lower === "auto" ? 1 : 0);
      set("flexShrink", lower === "none" ? 0 : 1);
      set("flexBasis", "auto");
      return keys;
    }
    const parts = splitTopLevel(whole, " ").filter(Boolean);
    const grow = parts[0] != null ? coerceNumber(parts[0]) : 0;
    const shrink = parts[1] != null ? coerceNumber(parts[1]) : 1;
    const basis = parts[2] != null ? coerceLength(parts[2], {}) : "0%";
    set("flex", typeof grow === "number" ? grow : coerceLength(whole, {}));
    set("flexGrow", grow);
    set("flexShrink", shrink);
    set("flexBasis", basis);
    return keys;
  }
  if (key === "flexFlow") {
    const parts = splitTopLevel(whole, " ").filter(Boolean);
    if (!parts.length) return null;
    for (const part of parts) {
      if (/wrap/.test(part)) set("flexWrap", part);
      else set("flexDirection", part);
    }
    return keys;
  }
  if (key === "gridColumn" || key === "gridRow") {
    const parts = splitTopLevel(whole, "/").map((part) => part.trim()).filter(Boolean);
    set(key, whole);
    if (parts.length) set(key + "Start", parts[0]);
    set(key + "End", parts.length > 1 ? parts[1] : "auto");
    return keys;
  }
  if (key === "gridArea") {
    const parts = whole.split("/").map((part) => part.trim());
    const rowStart = parts[0] && parts[0] !== "" ? parts[0] : "auto";
    const colStart = parts[1] && parts[1] !== "" ? parts[1] : rowStart;
    const rowEnd = parts[2] && parts[2] !== "" ? parts[2] : rowStart;
    const colEnd = parts[3] && parts[3] !== "" ? parts[3] : colStart;
    set("gridRowStart", rowStart);
    set("gridColumnStart", colStart);
    set("gridRowEnd", rowEnd);
    set("gridColumnEnd", colEnd);
    return keys;
  }
  if (key === "font") {
    const parsed = parseFontShorthand(whole, context || void 0);
    if (!parsed) return null;
    set("font", whole);
    set("fontStyle", parsed.fontStyle);
    set("fontWeight", parsed.fontWeight);
    set("fontSize", parsed.fontSize);
    set("fontFamily", parsed.fontFamily);
    set("lineHeight", parsed.lineHeight != null ? parsed.lineHeight : "normal");
    return keys;
  }
  return null;
}
function restructureRuntimeValue(computed, key, text) {
  if (key === "background" || key === "backgroundImage") {
    const parsed = parseBackground(text);
    computed[key] = parsed || text;
    return;
  }
  if (key === "boxShadow") {
    const layers = parseShadowLayers(text);
    computed.boxShadow = layers[0] || parseShadow("none");
    computed.boxShadowLayers = layers;
    return;
  }
  if (key === "textShadow") {
    computed.textShadow = parseShadow(text);
    return;
  }
  computed[key] = text;
}
function applyElementVariables(computed, vars) {
  const legacyRaw = typeof globalThis !== "undefined" && globalThis.__typoraDisableRuntimeVarRestructure === true;
  for (const key of Object.keys(computed)) {
    const value = computed[key];
    if (typeof value === "string") {
      if (!value.includes("var(")) continue;
      const next = substituteVars(value, vars);
      if (legacyRaw) computed[key] = next;
      else restructureRuntimeValue(computed, key, resolveColorMix(next));
      continue;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const inner of Object.keys(value)) {
        const nested = value[inner];
        if (typeof nested === "string" && nested.includes("var(")) {
          const next = substituteVars(nested, vars);
          value[inner] = legacyRaw ? next : resolveColorMix(next);
        }
      }
    }
  }
}
function variablesFor(node, parentComputed, matched, inline) {
  const parentVars = parentComputed && parentComputed._vars;
  let hasOwnVars = false;
  for (const rule of matched) {
    if (!rule.vars) continue;
    for (const _key in rule.vars) {
      hasOwnVars = true;
      break;
    }
    if (hasOwnVars) break;
  }
  if (!hasOwnVars) {
    for (const key in inline) {
      if (key.startsWith("--") && inline[key] != null && inline[key] !== "") {
        hasOwnVars = true;
        break;
      }
    }
  }
  if (parentVars && !hasOwnVars && VARS_DEFAULTS_VERSION.get(parentVars) === ACTIVE_VAR_DEFAULTS_VERSION) {
    return parentVars;
  }
  const vars = { ...ACTIVE_VAR_DEFAULTS };
  if (parentVars) Object.assign(vars, parentVars);
  for (const rule of matched) if (rule.vars) Object.assign(vars, rule.vars);
  for (const key in inline) {
    const value = inline[key];
    if (key.startsWith("--") && value != null && value !== "") vars[key] = String(value);
  }
  VARS_DEFAULTS_VERSION.set(vars, ACTIVE_VAR_DEFAULTS_VERSION);
  return vars;
}
var LAYOUT_CLASSES = /* @__PURE__ */ new Set();
var ATTRIBUTE_NAMES = /* @__PURE__ */ new Set();
var textWidthHook = null;
function setTextWidthHook(fn) {
  textWidthHook = typeof fn === "function" ? fn : null;
}
function rebuildLayoutClasses() {
  const set = /* @__PURE__ */ new Set();
  const attributes = /* @__PURE__ */ new Set();
  for (const rule of ACTIVE_RULES) {
    const style = rule.style || {};
    if (!Object.keys(style).some((key) => ACTIVE_LAYOUT_PROPS.has(key))) continue;
    for (const match of String(rule.selector || "").matchAll(/\.([A-Za-z0-9_-]+)/g)) set.add(match[1]);
  }
  for (const rule of ACTIVE_RULES) {
    for (const match of String(rule.selector || "").matchAll(/\[([^\]]+)\]/g)) {
      const name = match[1].trim().split(/[~^$*|=\s]/)[0];
      if (name) attributes.add(name);
    }
    for (const match of JSON.stringify(rule.style || {}).matchAll(/attr\(\s*([\w-]+)/g)) attributes.add(match[1]);
  }
  for (const name of ["disabled", "checked", "hidden", "selected", "readonly", "required", "aria-disabled", "aria-checked", "role"]) attributes.add(name);
  LAYOUT_CLASSES = set;
  ATTRIBUTE_NAMES = attributes;
}
var BROAD_STRUCTURAL_SELECTOR_RE = /:has\(|:empty|:last-child|:only-child|:nth-child|:nth-last-child|:first-of-type|:last-of-type|:only-of-type|:nth-of-type|:nth-last-of-type|[+~]/;
var FIRST_CHILD_SELECTOR_RE = /:first-child/;
var STYLE_CHANGE_ANCESTOR_SELECTOR_RE = /:has\(|[+~]/;
var STRUCTURE_INVALIDATES_COMPUTED = false;
var APPEND_INVALIDATES_COMPUTED = false;
var FIRST_CHILD_ONLY_STRUCTURE = false;
var STYLE_CHANGE_INVALIDATES_ANCESTORS = false;
var TEXT_CONTENT_INVALIDATES_COMPUTED = true;
function refreshStructuralInvalidation() {
  const selectors = [...ACTIVE_RULES, ...ACTIVE_PSEUDO_RULES].map((rule) => String(rule && rule.selector || ""));
  const broad = selectors.some((selector) => BROAD_STRUCTURAL_SELECTOR_RE.test(selector));
  const first = selectors.some((selector) => FIRST_CHILD_SELECTOR_RE.test(selector));
  STRUCTURE_INVALIDATES_COMPUTED = broad || first;
  APPEND_INVALIDATES_COMPUTED = broad;
  FIRST_CHILD_ONLY_STRUCTURE = !broad && first;
  STYLE_CHANGE_INVALIDATES_ANCESTORS = selectors.some((selector) => STYLE_CHANGE_ANCESTOR_SELECTOR_RE.test(selector));
  FOCUS_AFFECTS_ANCESTORS = selectors.some((selector) => FOCUS_ANCESTOR_SELECTOR_RE.test(selector));
  FOCUS_AFFECTS_LAYOUT = [...ACTIVE_RULES, ...ACTIVE_PSEUDO_RULES].some((rule) => {
    if (!rule || !rule.style) return false;
    if (!FOCUS_SELECTOR_RE.test(String(rule.selector || ""))) return false;
    return Object.keys(rule.style).some((key) => ACTIVE_LAYOUT_PROPS.has(stylePropKey(key)));
  });
  TEXT_CONTENT_INVALIDATES_COMPUTED = selectors.some((selector) => /:empty|:has\(|::first-letter|::first-line/.test(selector));
  refreshLayoutVarDependencies();
}
var CLASS_ANCESTOR_RULES = /* @__PURE__ */ new Map();
var CLASS_ANCESTOR_WILDCARD = false;
var CLASS_ANCESTOR_READY = false;
function rebuildClassDependencies() {
  const map = /* @__PURE__ */ new Map();
  let wildcard = false;
  const add = (cls, subject) => {
    let list = map.get(cls);
    if (!list) {
      list = [];
      map.set(cls, list);
    }
    list.push(subject);
  };
  for (const rule of [...ACTIVE_RULES, ...ACTIVE_PSEUDO_RULES]) {
    if (!rule) continue;
    const selector = String(rule.selector || "");
    if (!selector) continue;
    if (/\[class\b/i.test(selector)) {
      wildcard = true;
      break;
    }
    for (const part of splitSelectorList2(selector)) {
      const complex = tokenizeComplex(part);
      if (complex.length < 2) continue;
      const subjectText = complex[complex.length - 1].text;
      const pseudoArgs = subjectText.match(/\([^)]*\)/g);
      if (pseudoArgs && pseudoArgs.some((arg) => /[\s>+~]/.test(arg))) {
        wildcard = true;
        break;
      }
      for (let index = 0; index < complex.length - 1; index += 1) {
        const tokens = complex[index].text.match(/\.([A-Za-z0-9_-]+)/g);
        if (!tokens) continue;
        for (const token of tokens) add(token.slice(1), subjectText);
      }
    }
    if (wildcard) break;
  }
  const dedup = /* @__PURE__ */ new Map();
  for (const [cls, list] of map) dedup.set(cls, [...new Set(list)]);
  CLASS_ANCESTOR_RULES = dedup;
  CLASS_ANCESTOR_WILDCARD = wildcard;
  CLASS_ANCESTOR_READY = true;
}
function firstElementChildOfElement(node) {
  for (const child of node._children || []) {
    if (child && child.nodeType === 1 && !child._pseudo) return child;
  }
  return null;
}
function setActiveRules(rules) {
  ACTIVE_RULES = Array.isArray(rules) ? rules : [];
  rebuildLayoutClasses();
  refreshStructuralInvalidation();
  refreshActiveRuleIndex();
  rebuildClassDependencies();
  refreshPseudoSyncPlan();
  invalidatePseudoSyncAll();
}
var ACTIVE_PSEUDO_RULES = [];
var ACTIVE_FIRST_LINE_RULES = [];
var FIRST_LINE_RULES_VERSION = 0;
var PSEUDO_RULES_REV = 0;
var PSEUDO_SYNC_ACTIVE = 0;
var PSEUDO_SYNC_STATE_COUNT = 0;
var PSEUDO_SYNC_STATES = /* @__PURE__ */ new WeakMap();
var PSEUDO_SYNC_PLAN = {
  active: false,
  unsafe: false,
  attr: false,
  text: false,
  focus: false,
  structural: false,
  sibling: false,
  has: false,
  ancestorClasses: /* @__PURE__ */ new Set(),
  subjectClasses: /* @__PURE__ */ new Set(),
  subjectClassWildcard: false,
  ancestorWildcard: false,
  ancestorAttr: false
};
function invalidatePseudoSyncAll() {
  PSEUDO_RULES_REV += 1;
}
function refreshPseudoSyncPlan() {
  const plan = {
    active: false,
    unsafe: false,
    attr: false,
    text: false,
    focus: false,
    structural: false,
    sibling: false,
    has: false,
    ancestorClasses: /* @__PURE__ */ new Set(),
    subjectClasses: /* @__PURE__ */ new Set(),
    subjectClassWildcard: false,
    ancestorWildcard: false,
    ancestorAttr: false
  };
  const rules = (ACTIVE_PSEUDO_RULES || []).filter((rule) => rule && (rule.pseudo === "::before" || rule.pseudo === "::after"));
  plan.active = rules.length > 0;
  for (const rule of rules) {
    if (rule.container) plan.unsafe = true;
    if (rule.content && rule.content.type === "attr") plan.attr = true;
    const selector = String(rule.selector || "");
    if (!selector) continue;
    if (/[#\[]|:(?:disabled|enabled|checked)(?![A-Za-z-])/.test(selector)) plan.attr = true;
    if (/:has\(/.test(selector)) {
      plan.has = true;
      plan.text = true;
    }
    if (/:empty(?![A-Za-z-])/.test(selector)) plan.text = true;
    if (/:focus(?:-visible|-within)?(?![A-Za-z-])/.test(selector)) plan.focus = true;
    if (/[+~]/.test(selector)) plan.sibling = true;
    if (/:empty(?![A-Za-z-])|:first-child(?![A-Za-z-])|:last-child(?![A-Za-z-])|:only-child(?![A-Za-z-])|:nth-(?:last-)?child\(|:first-of-type(?![A-Za-z-])|:last-of-type(?![A-Za-z-])|:only-of-type(?![A-Za-z-])|:nth-(?:last-)?of-type\(/.test(selector)) {
      plan.structural = true;
    }
    if (/:(?:is|where|not|has)\([^)]*[\s>+~][^)]*\)/.test(selector)) {
      plan.ancestorWildcard = true;
      plan.ancestorAttr = true;
    }
    for (const part of splitSelectorList2(selector)) {
      const complex = tokenizeComplex(part);
      if (!complex || !complex.length) continue;
      const subject = complex[complex.length - 1].text;
      if (/\[class\b/i.test(subject)) plan.subjectClassWildcard = true;
      for (const token of subject.match(/\.([A-Za-z0-9_-]+)/g) || []) {
        plan.subjectClasses.add(token.slice(1));
      }
      if (/:hover(?![A-Za-z-])/.test(subject)) plan.subjectClasses.add("hover");
      if (/:active(?![A-Za-z-])/.test(subject)) plan.subjectClasses.add("pressed");
      for (let index = 0; index < complex.length - 1; index += 1) {
        const compound = complex[index].text;
        if (/\[class\b/i.test(compound)) plan.ancestorWildcard = true;
        for (const token of compound.match(/\.([A-Za-z0-9_-]+)/g) || []) {
          plan.ancestorClasses.add(token.slice(1));
        }
        if (/:hover(?![A-Za-z-])/.test(compound)) plan.ancestorClasses.add("hover");
        if (/:active(?![A-Za-z-])/.test(compound)) plan.ancestorClasses.add("pressed");
        if (/[#\[]|:(?:disabled|enabled|checked|focus|focus-visible|focus-within)(?![A-Za-z-])/.test(compound)) {
          plan.ancestorAttr = true;
        }
      }
    }
  }
  PSEUDO_SYNC_PLAN = plan;
}
function pseudoStatesAlong(node, visitor) {
  let cursor = node;
  let guard = 0;
  while (cursor && guard++ < 1e5) {
    const state = PSEUDO_SYNC_STATES.get(cursor);
    if (state) visitor(state);
    cursor = cursor.parentElement || null;
  }
}
function markPseudoFull(node) {
  if (!node || node.nodeType !== 1 || node._pseudo) return;
  pseudoStatesAlong(node, (state) => {
    state.full = true;
  });
}
function notePseudoTextMutation(node) {
  if (PSEUDO_SYNC_ACTIVE || !PSEUDO_SYNC_PLAN.active || !PSEUDO_SYNC_PLAN.text || !PSEUDO_SYNC_STATE_COUNT) return;
  if (!node || node.nodeType !== 1 || node._pseudo) return;
  const plan = PSEUDO_SYNC_PLAN;
  pseudoStatesAlong(node, (state) => {
    if (plan.has || plan.ancestorWildcard) {
      state.full = true;
      return;
    }
    if (plan.sibling) {
      state.subtrees.add(node.parentElement || node);
      return;
    }
    if (plan.structural) {
      state.subtrees.add(node);
      return;
    }
    state.nodes.add(node);
  });
}
function notePseudoStructureMutation(parent, child, op) {
  if (PSEUDO_SYNC_ACTIVE || !PSEUDO_SYNC_PLAN.active || !PSEUDO_SYNC_STATE_COUNT) return;
  const plan = PSEUDO_SYNC_PLAN;
  const full = plan.has || plan.ancestorWildcard;
  const parentNode = parent && parent.nodeType === 1 && !parent._pseudo ? parent : null;
  const childNode = child && child.nodeType === 1 && !child._pseudo ? child : null;
  const childPseudo = !!(child && child._pseudo);
  if (!full && !childPseudo && op !== "insert" && !plan.structural && !plan.sibling) return;
  const mark = (state) => {
    if (full) {
      state.full = true;
      return;
    }
    if (childPseudo) {
      if (parentNode) state.nodes.add(parentNode);
      return;
    }
    if (plan.structural || plan.sibling) {
      if (parentNode) state.subtrees.add(parentNode.parentElement || parentNode);
      else if (childNode) state.subtrees.add(childNode);
      return;
    }
    if (op === "insert" && childNode) state.subtrees.add(childNode);
  };
  if (op === "insert" && childNode) pseudoStatesAlong(childNode, mark);
  else if (parentNode) pseudoStatesAlong(parentNode, mark);
}
function notePseudoClassChange(node, changedClasses) {
  if (PSEUDO_SYNC_ACTIVE || !PSEUDO_SYNC_PLAN.active || !PSEUDO_SYNC_STATE_COUNT) return;
  if (!node || node.nodeType !== 1 || node._pseudo) return;
  const classes = Array.isArray(changedClasses) ? changedClasses : [];
  if (!classes.length) return;
  const plan = PSEUDO_SYNC_PLAN;
  const wildcard = plan.has || plan.ancestorWildcard;
  let touchedSubject = plan.subjectClassWildcard;
  if (!touchedSubject) {
    for (const cls of classes) {
      if (plan.subjectClasses.has(String(cls))) {
        touchedSubject = true;
        break;
      }
    }
  }
  let touchedAncestor = false;
  for (const cls of classes) {
    if (plan.ancestorClasses.has(String(cls))) {
      touchedAncestor = true;
      break;
    }
  }
  if (!wildcard && !touchedSubject && !touchedAncestor) return;
  pseudoStatesAlong(node, (state) => {
    if (wildcard) {
      state.full = true;
      return;
    }
    if (plan.sibling && touchedAncestor) {
      state.subtrees.add(node.parentElement || node);
      return;
    }
    if (touchedAncestor) state.subtrees.add(node);
    else state.nodes.add(node);
  });
}
function notePseudoAttrChange(node) {
  if (PSEUDO_SYNC_ACTIVE || !PSEUDO_SYNC_PLAN.active || !PSEUDO_SYNC_PLAN.attr || !PSEUDO_SYNC_STATE_COUNT) return;
  if (!node || node.nodeType !== 1 || node._pseudo) return;
  const plan = PSEUDO_SYNC_PLAN;
  pseudoStatesAlong(node, (state) => {
    if (plan.has || plan.ancestorWildcard) {
      state.full = true;
      return;
    }
    state.nodes.add(node);
    if (plan.sibling) state.subtrees.add(node.parentElement || node);
    else if (plan.ancestorAttr) state.subtrees.add(node);
  });
}
function notePseudoFocusChange(node) {
  if (PSEUDO_SYNC_ACTIVE || !PSEUDO_SYNC_PLAN.active || !PSEUDO_SYNC_PLAN.focus || !PSEUDO_SYNC_STATE_COUNT) return;
  markPseudoFull(node);
}
function setActivePseudoRules(rules) {
  ACTIVE_PSEUDO_RULES = Array.isArray(rules) ? rules : [];
  ACTIVE_FIRST_LINE_RULES = ACTIVE_PSEUDO_RULES.filter((rule) => rule && rule.pseudo === "::first-line");
  FIRST_LINE_RULES_VERSION += 1;
  refreshStructuralInvalidation();
  rebuildClassDependencies();
  refreshPseudoSyncPlan();
  invalidatePseudoSyncAll();
}
function firstLineStyleOf(node) {
  if (!node || node.nodeType === 3 || !ACTIVE_FIRST_LINE_RULES.length) return null;
  const base = baseLayoutStyleOf(node);
  if (node._firstLineBase === base && node._firstLineVersion === FIRST_LINE_RULES_VERSION && node._firstLineComputed !== void 0) {
    return node._firstLineComputed;
  }
  const matched = [];
  for (const rule of ACTIVE_FIRST_LINE_RULES) {
    if (rule.media && !ruleMediaMatches(rule)) continue;
    if (rule.container && !containerRuleMatches(node, rule.container, ACTIVE_RULES, {})) continue;
    if (!matches(node, rule.selector)) continue;
    matched.push(cascadeOrder(rule));
  }
  let computed = null;
  if (matched.length) {
    matched.sort(compareCascade);
    computed = { ...base };
    for (const rule of matched) {
      if (!rule.style) continue;
      for (const key of Object.keys(rule.style)) computed[key] = rule.style[key];
    }
  }
  node._firstLineBase = base;
  node._firstLineVersion = FIRST_LINE_RULES_VERSION;
  node._firstLineComputed = computed;
  return computed;
}
function visitPseudoElements(root) {
  const visit = (node) => {
    if (!node || node.nodeType !== 1) return;
    if (!node._pseudo) {
      syncPseudo(node, "::before");
      syncPseudo(node, "::after");
    }
    for (const child of node._children.slice()) visit(child);
  };
  visit(root);
}
function syncPseudoElements(root) {
  if (!ACTIVE_PSEUDO_RULES.length || !root) return root;
  if (globalThis.__typoraDisableSyncPseudoIncremental === true) {
    PSEUDO_SYNC_ACTIVE += 1;
    try {
      visitPseudoElements(root);
    } finally {
      PSEUDO_SYNC_ACTIVE -= 1;
    }
    invalidatePseudoSyncAll();
    if (PSEUDO_SYNC_STATES.delete(root)) PSEUDO_SYNC_STATE_COUNT = Math.max(0, PSEUDO_SYNC_STATE_COUNT - 1);
    return root;
  }
  if (PSEUDO_SYNC_PLAN.unsafe) {
    PSEUDO_SYNC_ACTIVE += 1;
    try {
      visitPseudoElements(root);
    } finally {
      PSEUDO_SYNC_ACTIVE -= 1;
    }
    return root;
  }
  let state = PSEUDO_SYNC_STATES.get(root);
  if (!state) {
    state = { rev: -1, synced: false, full: false, nodes: /* @__PURE__ */ new Set(), subtrees: /* @__PURE__ */ new Set() };
    PSEUDO_SYNC_STATES.set(root, state);
    PSEUDO_SYNC_STATE_COUNT += 1;
  }
  if (!state.synced || state.full || state.rev !== PSEUDO_RULES_REV) {
    PSEUDO_SYNC_ACTIVE += 1;
    try {
      visitPseudoElements(root);
    } finally {
      PSEUDO_SYNC_ACTIVE -= 1;
    }
    state.synced = true;
    state.full = false;
    state.rev = PSEUDO_RULES_REV;
    state.nodes.clear();
    state.subtrees.clear();
    return root;
  }
  if (!state.nodes.size && !state.subtrees.size) return root;
  const nodes = state.nodes;
  const subtrees = state.subtrees;
  PSEUDO_SYNC_ACTIVE += 1;
  try {
    const walk = (node, inheritedDirty) => {
      if (!node || node.nodeType !== 1) return;
      const inSubtree = inheritedDirty || subtrees.has(node);
      if (!node._pseudo && (inSubtree || nodes.has(node))) {
        syncPseudo(node, "::before");
        syncPseudo(node, "::after");
      }
      for (const child of node._children.slice()) walk(child, inSubtree);
    };
    walk(root, false);
  } finally {
    PSEUDO_SYNC_ACTIVE -= 1;
    state.nodes.clear();
    state.subtrees.clear();
  }
  return root;
}
function pseudoText(host2, content) {
  if (!content) return "";
  if (content.type === "string") return String(content.value == null ? "" : content.value);
  if (content.type === "attr") {
    const value = host2.getAttribute ? host2.getAttribute(content.value) : null;
    return value == null ? "" : String(value);
  }
  return "";
}
function setPseudoText(node, text) {
  const run = node._children.find((child) => child.nodeType === 3) || null;
  if (!text) {
    if (run) {
      const index = node._children.indexOf(run);
      if (index >= 0) node._children.splice(index, 1);
      run.parentElement = null;
    }
    return;
  }
  if (run) {
    run._text = text;
    run._computed = null;
    return;
  }
  const created = new UINode("#text");
  created._text = text;
  created.parentElement = node;
  node._children.push(created);
}
function syncPseudo(host2, which) {
  const matched = [];
  for (const rule of ACTIVE_PSEUDO_RULES) {
    if (rule.pseudo !== which) continue;
    if (rule.media && !ruleMediaMatches(rule)) continue;
    if (!matches(host2, rule.selector)) continue;
    matched.push(cascadeOrder(rule));
  }
  const existing = host2._children.find((child) => child._pseudo === which) || null;
  if (!matched.length) {
    if (existing) {
      const index = host2._children.indexOf(existing);
      if (index >= 0) host2._children.splice(index, 1);
      recordStructureMutation(host2, existing, "remove");
      existing.parentElement = null;
      invalidateSelectorCache();
    }
    return;
  }
  matched.sort(compareCascade);
  const style = {};
  let content = null;
  for (const rule of matched) {
    Object.assign(style, rule.style);
    if (rule.content) content = rule.content;
  }
  const generated = !!content && content.type !== "none";
  if (!generated) {
    if (existing) {
      const index = host2._children.indexOf(existing);
      if (index >= 0) host2._children.splice(index, 1);
      recordStructureMutation(host2, existing, "remove");
      existing.parentElement = null;
      invalidateSelectorCache();
    }
    return;
  }
  const text = pseudoText(host2, content);
  if (existing) {
    const styleChanged = JSON.stringify(existing.baseStyle || {}) !== JSON.stringify(style);
    const oldRun = existing._children.find((child) => child.nodeType === 3) || null;
    const textChanged = (oldRun ? oldRun._text : "") !== text;
    if (styleChanged) recordStyleMutation(existing, "pseudo", "self");
    existing.baseStyle = style;
    existing._computed = null;
    setPseudoText(existing, text);
    if (textChanged) recordTextMutation(existing);
    return;
  }
  const node = new UINode("span");
  node._pseudo = which;
  node._pseudoHost = host2;
  node.baseStyle = style;
  node._computed = null;
  node._computedTouched = true;
  node.parentElement = host2;
  if (which === "::before") host2._children.unshift(node);
  else host2._children.push(node);
  recordStructureMutation(host2, node, "insert");
  invalidateSelectorCache();
  MUTATION_EPOCH += 1;
  setPseudoText(node, text);
}
function baseLayoutStyleOf(node) {
  if (!node) return INITIAL_STYLE;
  return node._computed || resolveComputedStyle(node, ACTIVE_RULES);
}
function inheritedAnimatedColorOf(node, style) {
  if (!node || style && style._inheritsColor === false) return null;
  for (let cursor = node.parentElement; cursor; cursor = cursor.parentElement) {
    const overlay = cursor._animatedStyle;
    if (overlay && overlay.color != null) {
      const color = String(overlay.color).trim();
      if (color) return color;
    }
    if (cursor._computed && cursor._computed._inheritsColor === false) return null;
  }
  return null;
}
function layoutStyleOf(node) {
  const style = baseLayoutStyleOf(node);
  const overlay = node._animatedStyle;
  const hasOverlay = !!(overlay && Object.keys(overlay).length);
  const ownAnimatedColor = hasOverlay && overlay.color != null ? String(overlay.color) : null;
  const inheritedColor = ownAnimatedColor == null ? inheritedAnimatedColorOf(node, style) : null;
  const animatedColor = ownAnimatedColor != null ? ownAnimatedColor : inheritedColor;
  const colorChanged = animatedColor != null && String(animatedColor) !== String(style.color);
  if (!hasOverlay && !inheritedColor) return style;
  let out = style;
  if (inheritedColor != null && !hasOverlay) {
    if (colorChanged) {
      out = { ...style, color: inheritedColor };
      const raw = style._currentColorRaw;
      if (raw) for (const key of Object.keys(raw)) out[key] = resolveCurrentColor(raw[key], inheritedColor);
    }
    return out;
  }
  let overlayChanges = false;
  for (const key of Object.keys(overlay)) {
    if (overlay[key] !== style[key]) {
      overlayChanges = true;
      break;
    }
  }
  if (!colorChanged && !overlayChanges) return style;
  out = { ...style };
  if (colorChanged) {
    out.color = animatedColor;
    const raw = style._currentColorRaw;
    if (raw) for (const key of Object.keys(raw)) out[key] = resolveCurrentColor(raw[key], animatedColor);
  }
  for (const key of Object.keys(overlay)) out[key] = overlay[key];
  return out;
}
function hasLayoutSource(node) {
  if (!node) return false;
  if (node.dirty && node.dirty.layout && node._paintSource) return true;
  for (const child of node._children || []) {
    if (hasLayoutSource(child)) return true;
  }
  return false;
}
function positionedAncestorOf(node) {
  for (let cursor = node; cursor; cursor = cursor.parentElement) {
    const position = String(layoutStyleOf(cursor).position || "").trim().toLowerCase();
    if (position === "fixed" || position === "absolute" || position === "sticky") return cursor;
  }
  return null;
}
function isScrollContainer(style) {
  const y = String(style && (style.overflowY || style.overflow) || "visible").trim().toLowerCase();
  const x = String(style && (style.overflowX || style.overflow) || "visible").trim().toLowerCase();
  return ["auto", "scroll", "overlay"].includes(y) || ["auto", "scroll", "overlay"].includes(x);
}
function ancestorScrollOf(node) {
  let x = 0;
  let y = 0;
  for (let parent = node && node.parentElement; parent; parent = parent.parentElement) {
    if (!isScrollContainer(layoutStyleOf(parent))) continue;
    x += Number(parent.data && parent.data.scrollLeft) || 0;
    y += Number(parent.data && parent.data.scrollTop) || 0;
  }
  return { x, y };
}
function contentExtent(node, includeSelfBox = true) {
  let right = node.layout.x + node.layout.w;
  let bottom = includeSelfBox ? node.layout.y + node.layout.h : node.layout.y;
  const walk = (current) => {
    for (const child of current._children || []) {
      if (!child || child.nodeType !== 1) continue;
      const style = layoutStyleOf(child);
      if (String(style.display || "").trim() === "none") continue;
      right = Math.max(right, child.layout.x + child.layout.w);
      bottom = Math.max(bottom, child.layout.y + child.layout.h);
      walk(child);
    }
  };
  walk(node);
  return { right, bottom };
}
function markScrollOffsetDirty(node) {
  node.markDirty(globalThis.__typoraScrollDirtyLayoutLegacy === true ? "layout" : "paint");
}
var lengthPx = (value, reference, fontSize) => {
  if (value == null || value === "" || value === "auto") return null;
  const text = String(value).trim();
  const number = Number.parseFloat(text);
  if (!Number.isFinite(number)) return null;
  if (text.endsWith("%")) return reference * number / 100;
  if (text.endsWith("em")) return number * (fontSize || 16);
  return number;
};
function clientBorderInsets(node) {
  const frame = node._frame;
  if (frame) {
    return {
      left: Number(frame.borderLeft) || 0,
      right: Number(frame.borderRight) || 0,
      top: Number(frame.borderTop) || 0,
      bottom: Number(frame.borderBottom) || 0
    };
  }
  const style = layoutStyleOf(node);
  const fontPx = Number.parseFloat(String(style.fontSize || 16)) || 16;
  const refW = Number(node.layout && node.layout.w) || 0;
  const px = (key) => Number(lengthPx(style[key], refW, fontPx)) || 0;
  return {
    left: px("borderLeftWidth"),
    right: px("borderRightWidth"),
    top: px("borderTopWidth"),
    bottom: px("borderBottomWidth")
  };
}
function stickyTranslationOf(node) {
  if (!node) return { x: 0, y: 0 };
  const style = layoutStyleOf(node);
  if (String(style.position || "").trim().toLowerCase() !== "sticky") return { x: 0, y: 0 };
  let scroller = null;
  for (let parent2 = node.parentElement; parent2; parent2 = parent2.parentElement) {
    if (isScrollContainer(layoutStyleOf(parent2))) {
      scroller = parent2;
      break;
    }
  }
  if (!scroller) return { x: 0, y: 0 };
  const scrollTop = Number(scroller.data && scroller.data.scrollTop) || 0;
  const scrollLeft = Number(scroller.data && scroller.data.scrollLeft) || 0;
  const scrollHeight = Math.max(0, scroller.layout.h);
  const scrollWidth = Math.max(0, scroller.layout.w);
  const scrollerStyle = layoutStyleOf(scroller);
  const frame = scroller._frame;
  const borderTop = frame ? Number(frame.borderTop) || 0 : Number.parseFloat(String(scrollerStyle.borderTopWidth || 0)) || 0;
  const borderLeft = frame ? Number(frame.borderLeft) || 0 : Number.parseFloat(String(scrollerStyle.borderLeftWidth || 0)) || 0;
  const fontSize = Number.parseFloat(String(style.fontSize || 16)) || 16;
  const top = lengthPx(style.top, scrollHeight, fontSize);
  const bottom = lengthPx(style.bottom, scrollHeight, fontSize);
  const left = lengthPx(style.left, scrollWidth, fontSize);
  const right = lengthPx(style.right, scrollWidth, fontSize);
  let dx = 0;
  let dy = 0;
  const staticTop = node.layout.y - scrollTop;
  const staticLeft = node.layout.x - scrollLeft;
  const viewTop = scroller.layout.y + borderTop;
  const viewLeft = scroller.layout.x + borderLeft;
  if (top != null && staticTop < viewTop + top) dy = viewTop + top - staticTop;
  else if (bottom != null && staticTop + node.layout.h > viewTop + scrollHeight - bottom) {
    dy = viewTop + scrollHeight - bottom - (staticTop + node.layout.h);
  }
  if (left != null && staticLeft < viewLeft + left) dx = viewLeft + left - staticLeft;
  else if (right != null && staticLeft + node.layout.w > viewLeft + scrollWidth - right) {
    dx = viewLeft + scrollWidth - right - (staticLeft + node.layout.w);
  }
  const parent = node.parentElement;
  if (parent) {
    const minY = parent.layout.y - node.layout.y;
    const maxY = parent.layout.y + parent.layout.h - node.layout.y - node.layout.h;
    dy = Math.min(Math.max(dy, minY), Math.max(minY, maxY));
    const minX = parent.layout.x - node.layout.x;
    const maxX = parent.layout.x + parent.layout.w - node.layout.x - node.layout.w;
    dx = Math.min(Math.max(dx, minX), Math.max(minX, maxX));
  }
  return { x: dx, y: dy };
}
function fixedAncestorOf(node) {
  for (let cursor = node; cursor; cursor = cursor.parentElement) {
    const position = String(layoutStyleOf(cursor).position || "").trim().toLowerCase();
    if (position === "fixed") return cursor;
  }
  return null;
}
function scopedAncestorOf(node, root, viewport) {
  let box = null;
  let boxPos = "";
  for (let cursor = node; cursor; cursor = cursor.parentElement) {
    const pos = String(layoutStyleOf(cursor).position || "").trim().toLowerCase();
    if (pos === "fixed" || pos === "absolute") {
      box = cursor;
      boxPos = pos;
      break;
    }
    if (cursor === root) break;
  }
  if (!box) return null;
  if (boxPos === "fixed") return box;
  let cb = null;
  for (let cursor = box.parentElement; cursor; cursor = cursor.parentElement) {
    const pos = String(layoutStyleOf(cursor).position || "").trim().toLowerCase();
    if (pos === "fixed" || pos === "absolute" || pos === "relative" || pos === "sticky") {
      cb = cursor;
      break;
    }
    if (cursor === root) break;
  }
  if (!cb) return box;
  if (String(layoutStyleOf(cb).position || "").trim().toLowerCase() !== "fixed") return fixedAncestorOf(node);
  const cl = cb.layout;
  if (viewport && cl && cl.x === 0 && cl.y === 0 && cl.w === viewport.width && cl.h === viewport.height) return box;
  return fixedAncestorOf(node);
}
var LOCAL_WIDTH_AUTO_RE = /^auto$/i;
var LOCAL_CONTENT_KEYWORD_RE = /^(min-content|max-content|fit-content)$/i;
var localStyleText = (value) => value == null ? "" : String(value).trim().toLowerCase();
function hasOutOfFlowDescendant(node) {
  for (const kid of node._children || []) {
    if (!kid || kid.nodeType !== 1 || kid._pseudo) continue;
    const style = layoutStyleOf(kid);
    const position = localStyleText(style.position) || "static";
    if (position === "absolute" || position === "fixed" || position === "sticky") return true;
    if (hasOutOfFlowDescendant(kid)) return true;
  }
  return false;
}
function localRootCandidate(node, box) {
  if (!node || node.nodeType !== 1 || node._pseudo || node === box) return null;
  if (node.dirty && node.dirty.layout && node._paintSource) return null;
  const style = layoutStyleOf(node);
  const position = localStyleText(style.position) || "static";
  if (position !== "static" && position !== "relative") return null;
  if (localStyleText(style.display) === "none") return null;
  const oldBox = node.layout;
  if (!oldBox || !(oldBox.w > 0) || !(oldBox.h > 0) || !Number.isFinite(oldBox.x) || !Number.isFinite(oldBox.y) || !Number.isFinite(oldBox.w) || !Number.isFinite(oldBox.h)) return null;
  const parent = node.parentElement;
  if (!parent) return null;
  const parentStyle = layoutStyleOf(parent);
  const parentDisplay = localStyleText(parentStyle.display) || "block";
  const flexParent = parentDisplay.includes("flex");
  const gridParent = parentDisplay.includes("grid");
  const widthValue = style.width;
  const widthAuto = widthValue == null || widthValue === "" || LOCAL_WIDTH_AUTO_RE.test(localStyleText(widthValue));
  const minWidthAuto = style.minWidth == null || style.minWidth === "" || localStyleText(style.minWidth) === "auto";
  if (widthAuto) {
    let widthIndependent = false;
    if (flexParent) {
      const direction = localStyleText(parentStyle.flexDirection) || "row";
      const wrap2 = localStyleText(parentStyle.flexWrap) || "nowrap";
      const basis = style.flexBasis;
      const basisAuto = basis == null || basis === "" || localStyleText(basis) === "auto" || LOCAL_CONTENT_KEYWORD_RE.test(localStyleText(basis));
      widthIndependent = (direction === "row" || direction === "row-reverse") && wrap2 !== "wrap" && wrap2 !== "wrap-reverse" && !minWidthAuto && !basisAuto;
    } else if (!gridParent) {
      const display = localStyleText(style.display) || "block";
      const floatValue = localStyleText(style.float) || "none";
      widthIndependent = floatValue === "none" && /^(block|flex|grid|list-item|table-caption|flow-root)$/.test(display);
    }
    if (!widthIndependent) return null;
  } else {
    const display = localStyleText(style.display) || "block";
    if (display.startsWith("inline")) return null;
    const flexDirection = localStyleText(parentStyle.flexDirection) || "row";
    const flexMainAxisRow = flexDirection === "row" || flexDirection === "row-reverse";
    if (gridParent && minWidthAuto) return null;
    if (flexParent && flexMainAxisRow && minWidthAuto) return null;
    if (LOCAL_CONTENT_KEYWORD_RE.test(localStyleText(widthValue))) return null;
  }
  for (const key of ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"]) {
    const value = style[key];
    if (typeof value === "string" && value.includes("%")) return null;
  }
  const overflowX = localStyleText(style.overflowX) || localStyleText(style.overflow) || "visible";
  const overflowY = localStyleText(style.overflowY) || localStyleText(style.overflow) || "visible";
  for (const value of [overflowX, overflowY]) {
    if (value === "auto" || value === "scroll" || value === "overlay") return null;
  }
  if (position === "static" && hasOutOfFlowDescendant(node)) return null;
  const heightValue = style.height;
  const heightText = localStyleText(heightValue);
  const heightAuto = heightValue == null || heightText === "" || heightText === "auto" || LOCAL_CONTENT_KEYWORD_RE.test(heightText);
  return {
    node,
    box: { x: oldBox.x, y: oldBox.y, w: oldBox.w, h: oldBox.h },
    autoHeight: heightAuto,
    fallback: box
  };
}
function localRootOf(source, box) {
  let cursor = source && source.nodeType === 3 ? source.parentElement : source;
  let found = null;
  while (cursor && cursor !== box) {
    const candidate = localRootCandidate(cursor, box);
    if (candidate) found = candidate;
    cursor = cursor.parentElement;
  }
  return found;
}
function layoutPlan(root, viewport) {
  const subtrees = [];
  const locals = [];
  const sources = [];
  const groups = /* @__PURE__ */ new Map();
  let full = false;
  const planProbe = globalThis.__typoraLayoutPlanProbe;
  const planStart = planProbe ? performance.now() : 0;
  if (planProbe) planProbe.calls = (planProbe.calls || 0) + 1;
  const localDisabled = globalThis.__typoraDisableLocalScopedLayout === true;
  const sourceLabel = (node) => {
    const tag = String(node.tagName || node.tag || "?").toLowerCase();
    const id = node.id ? "#" + String(node.id) : "";
    const classes = String(node.className || "").trim().split(/\s+/).filter(Boolean).slice(0, 2);
    return tag + id + (classes.length ? "." + classes.join(".") : "");
  };
  const addSource = (node) => {
    sources.push(sourceLabel(node));
    const box = scopedAncestorOf(node, root, viewport);
    if (!box || box === root) {
      full = true;
      return;
    }
    for (let cursor = box.parentElement; cursor; cursor = cursor.parentElement) {
      if (String(cursor.tagName || "").toLowerCase() === "html") break;
      if (cursor.dirty && cursor.dirty.layout && cursor._paintSource) {
        full = true;
        return;
      }
    }
    let group = groups.get(box);
    if (!group) {
      group = [];
      groups.set(box, group);
    }
    group.push(node);
  };
  if (globalThis.__typoraDisableSourceLayoutPlan === true) {
    if (planProbe) planProbe.scanPlans = (planProbe.scanPlans || 0) + 1;
    const visit = (node) => {
      if (planProbe) planProbe.scannedNodes = (planProbe.scannedNodes || 0) + 1;
      if (full) return;
      if (node.dirty && node.dirty.layout && node._paintSource) {
        addSource(node);
        return;
      }
      for (const child of node._children || []) visit(child);
    };
    visit(root);
  } else {
    if (planProbe) planProbe.sourcePlans = (planProbe.sourcePlans || 0) + 1;
    for (const node of PAINT_SOURCES) {
      if (planProbe) planProbe.sourceChecks = (planProbe.sourceChecks || 0) + 1;
      if (!node || !node.dirty || !node.dirty.layout || !node._paintSource) continue;
      let attached = node;
      while (attached && attached !== root) attached = attached.parentElement;
      if (attached !== root) continue;
      let ancestorSource = false;
      for (let cursor = node === root ? null : node.parentElement; cursor; cursor = cursor.parentElement) {
        if (cursor.dirty && cursor.dirty.layout && cursor._paintSource) {
          ancestorSource = true;
          break;
        }
        if (cursor === root) break;
      }
      if (ancestorSource) continue;
      if (planProbe) planProbe.planSources = (planProbe.planSources || 0) + 1;
      addSource(node);
      if (full) break;
    }
  }
  if (planProbe) planProbe.totalMs = (planProbe.totalMs || 0) + (performance.now() - planStart);
  if (full || !groups.size) return { full: true, subtrees: [], locals: [], sources };
  for (const [box, group] of groups) {
    if (!localDisabled) {
      const candidates = /* @__PURE__ */ new Map();
      let allLocal = true;
      for (const source of group) {
        const candidate = localRootOf(source, box);
        if (!candidate) {
          allLocal = false;
          break;
        }
        candidates.set(candidate.node, candidate);
      }
      if (allLocal && candidates.size) {
        for (const candidate of candidates.values()) locals.push(candidate);
        continue;
      }
    }
    subtrees.push(box);
  }
  if (!subtrees.length && !locals.length) return { full: true, subtrees: [], locals: [], sources };
  return { full: false, subtrees, locals, sources };
}
function canSkipLayoutFlush(node) {
  if (!node) return false;
  const root = node.getRootNode ? node.getRootNode() : null;
  if (root && root.dirty && !root.dirty.layout) return true;
  const box = positionedAncestorOf(node);
  if (!box) return false;
  for (let cursor = box.parentElement; cursor; cursor = cursor.parentElement) {
    if (String(cursor.tagName || "").toLowerCase() === "html") break;
    if (cursor.dirty && cursor.dirty.layout && cursor._paintSource) return false;
  }
  return !hasLayoutSource(box);
}
function clearLayoutSources(node, sources) {
  const probe = globalThis.__typoraLayoutClearProbe;
  if (Array.isArray(sources)) {
    if (probe) {
      probe.sourceCalls = (probe.sourceCalls || 0) + 1;
      probe.sourceNodes = (probe.sourceNodes || 0) + sources.length;
    }
    for (const source of sources) {
      if (source && source._paintSource && source.dirty) source.dirty.layout = false;
    }
    return;
  }
  if (!node) return;
  if (probe) {
    probe.fullCalls = (probe.fullCalls || 0) + 1;
    probe.fullNodes = (probe.fullNodes || 0) + 1;
  }
  if (node._paintSource && node.dirty) node.dirty.layout = false;
  for (const child of node._children || []) clearLayoutSources(child);
}
var LAYOUT_VERSION = 0;
function layoutVersion() {
  return LAYOUT_VERSION;
}
function setActiveElementHook(hook) {
  activeElementHook = hook;
}
var eventBubbleTail = null;
function setEventBubbleTail(hook) {
  eventBubbleTail = typeof hook === "function" ? hook : null;
}
var CASCADE_ORDER_CACHE = /* @__PURE__ */ new WeakMap();
function cascadeOrder(rule) {
  if (rule.specificity) return rule;
  const cached = CASCADE_ORDER_CACHE.get(rule);
  if (cached && cached.selector === rule.selector && cached.orderRaw === rule.order && cached.important === rule.important && cached.styleRef === rule.style && cached.varsRef === rule.vars) {
    return cached.value;
  }
  const value = { ...rule, specificity: specificityOf(rule.selector), order: rule.order ?? 0 };
  CASCADE_ORDER_CACHE.set(rule, { selector: rule.selector, orderRaw: rule.order, important: rule.important, styleRef: rule.style, varsRef: rule.vars, value });
  return value;
}
function cssTimeMs(value, fallback = 0) {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))\s*(ms|s)?$/i.exec(String(value == null ? "" : value).trim());
  if (!match) return fallback;
  const number = parseFloat(match[1]);
  if (!Number.isFinite(number)) return fallback;
  return (match[2] || "").toLowerCase() === "s" ? number * 1e3 : number;
}
function cssIterations(value, fallback = 1) {
  const text = String(value == null ? "" : value).trim().toLowerCase();
  if (text === "infinite" || text === "infinity") return Infinity;
  const number = parseFloat(text);
  return Number.isFinite(number) ? number : fallback;
}
function listAt(list, index, fallback) {
  if (!list.length) return fallback;
  return list[index % list.length];
}
function syncCssAnimations(node, computed) {
  const rawName = computed.animationName != null ? computed.animationName : computed.animation;
  if ((rawName == null || rawName === "") && node._cssAnimationSignature === "" && !(node._cssAnimations && node._cssAnimations.length)) return;
  const names = splitCssList(rawName).filter((name) => name);
  const durations = splitCssList(computed.animationDuration).map((value) => cssTimeMs(value, 0));
  const delays = splitCssList(computed.animationDelay).map((value) => cssTimeMs(value, 0));
  const easings = splitCssList(computed.animationTimingFunction);
  const iterations = splitCssList(computed.animationIterationCount).map((value) => cssIterations(value, 1));
  const directions = splitCssList(computed.animationDirection);
  const fills = splitCssList(computed.animationFillMode);
  const states = splitCssList(computed.animationPlayState);
  const configs = names.map((name, index) => ({
    name,
    duration: listAt(durations, index, 0),
    delay: listAt(delays, index, 0),
    easing: String(listAt(easings, index, "ease") || "ease"),
    iterations: listAt(iterations, index, 1),
    direction: String(listAt(directions, index, "normal") || "normal").toLowerCase(),
    fill: String(listAt(fills, index, "none") || "none").toLowerCase(),
    playState: String(listAt(states, index, "running") || "running").toLowerCase()
  }));
  const signature = configs.map((config) => [
    config.name,
    config.duration,
    config.delay,
    config.easing,
    config.iterations,
    config.direction,
    config.fill,
    config.playState
  ].join(":")).join("|");
  if (node._cssAnimationSignature === signature) return;
  node._cssAnimationSignature = signature;
  for (const animation of node._cssAnimations || []) animation.cancel();
  node._cssAnimations = [];
  const keyframes = getActiveKeyframes();
  for (const config of configs) {
    if (config.name.toLowerCase() === "none") continue;
    const frames = keyframes[config.name];
    if (!Array.isArray(frames) || !frames.length) continue;
    const animation = createAnimation(node, compiledKeyframesToFrames(frames), {
      duration: config.duration,
      delay: config.delay,
      easing: config.easing,
      iterations: config.iterations,
      direction: config.direction,
      fill: config.fill,
      animationName: config.name,
      pseudoElement: node._pseudo || "",
      immediate: true
    });
    animation._cssAnimation = true;
    node._cssAnimations.push(animation);
    if (config.playState === "paused") animation.pause();
  }
}
var CSS_WIDE_KEYWORDS = /* @__PURE__ */ new Set(["inherit", "initial", "unset", "revert", "revert-layer"]);
var EMPTY_IMPORTANT_SET = /* @__PURE__ */ new Set();
function isCssWideKeywordValue(value) {
  const first = value.charCodeAt(0) | 32;
  if (first !== 105 && first !== 117 && first !== 114) return false;
  return CSS_WIDE_KEYWORDS.has(value.trim().toLowerCase());
}
function resolveCssWideKeywords(computed, parentComputed) {
  for (const key of Object.keys(computed)) {
    const raw = computed[key];
    if (typeof raw !== "string") continue;
    const keyword = raw.trim().toLowerCase();
    if (!CSS_WIDE_KEYWORDS.has(keyword)) continue;
    const inherits = keyword === "inherit" || (keyword === "unset" || keyword === "revert" || keyword === "revert-layer") && INHERITED_PROPS.has(key);
    if (inherits && parentComputed && parentComputed[key] != null) {
      computed[key] = parentComputed[key];
    } else if (key === "display") {
      computed.display = "inline";
    } else if (INITIAL_STYLE[key] != null) {
      computed[key] = INITIAL_STYLE[key];
    } else {
      delete computed[key];
    }
  }
}
function styleValueEquivalent(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a && b && typeof a === "object") {
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (!styleValueEquivalent(a[key], b[key])) return false;
    }
    return true;
  }
  return a !== a && b !== b;
}
function sameComputedStyle(next, prev) {
  if (!next || !prev) return false;
  const nextKeys = Object.keys(next);
  const prevKeys = Object.keys(prev);
  if (nextKeys.length !== prevKeys.length) return false;
  for (const key of nextKeys) {
    if (!Object.prototype.hasOwnProperty.call(prev, key)) return false;
    if (!styleValueEquivalent(next[key], prev[key])) return false;
  }
  if (next._inheritsColor !== prev._inheritsColor) return false;
  const nextRaw = next._currentColorRaw;
  const prevRaw = prev._currentColorRaw;
  if (!!nextRaw !== !!prevRaw || nextRaw && !styleValueEquivalent(nextRaw, prevRaw)) return false;
  const nextVars = next._vars;
  const prevVars = prev._vars;
  if (!!nextVars !== !!prevVars || nextVars && !styleValueEquivalent(nextVars, prevVars)) return false;
  const nextImportant = next.important;
  const prevImportant = prev.important;
  if (nextImportant && prevImportant) {
    if (nextImportant.size !== prevImportant.size) return false;
    for (const name of nextImportant) if (!prevImportant.has(name)) return false;
  } else if (!!nextImportant !== !!prevImportant) return false;
  return true;
}
function resolveComputedStyle(node, rules = [], variables = {}) {
  const computed = { ...INITIAL_STYLE };
  const parent = node.parentElement;
  const parentComputed = parent ? parent._computed || resolveComputedStyle(parent, rules, variables) : null;
  if (parentComputed) {
    for (const key of INHERITED_PROPS) {
      if (parentComputed[key] != null) computed[key] = parentComputed[key];
    }
  }
  computed.display = defaultDisplay(node.tagName);
  const matched = [];
  const candidates = rules === ACTIVE_RULES ? candidateRulesForNode(node) : rules;
  for (const rule of candidates) {
    if (rule.media && !ruleMediaMatches(rule)) continue;
    if (rule.container && !containerRuleMatches(node, rule.container, rules, variables)) continue;
    if (!matches(node, rule.selector)) continue;
    matched.push(cascadeOrder(rule));
  }
  matched.sort(compareCascade);
  let important = null;
  const addImportant = (name) => {
    if (!important) important = /* @__PURE__ */ new Set();
    important.add(name);
  };
  const inlineValues = node.style && node.style._values && typeof node.style._values === "object" ? node.style._values : null;
  const bag = inlineValues || (node.style && typeof node.style.toJSON === "function" ? node.style.toJSON() : { ...node.style });
  const bootKeys = node._bootRuleKeys;
  let inline = bag;
  if (bootKeys) {
    inline = {};
    for (const key of Object.keys(bag)) {
      if (!bootKeys.has(key)) inline[key] = bag[key];
    }
  }
  let hasVars = ACTIVE_VAR_DEFAULTS_COUNT > 0 || !!(parentComputed && parentComputed._vars);
  if (!hasVars) {
    for (const rule of matched) if (rule.vars && Object.keys(rule.vars).length) {
      hasVars = true;
      break;
    }
  }
  if (!hasVars) {
    for (const key in inline) {
      if (key.startsWith("--") && inline[key] != null && inline[key] !== "") {
        hasVars = true;
        break;
      }
    }
  }
  const elementVars = hasVars ? variablesFor(node, parentComputed, matched, inline) : null;
  let computedHasVar = false;
  let computedHasWideKeyword = false;
  const vars = elementVars || EMPTY_STYLE_VARS;
  const applyEntries = (source, trackImportant = false, skipKeys = null) => {
    if (!source) return;
    for (const key of Object.keys(source)) {
      if (skipKeys !== null && skipKeys.has(key)) continue;
      const value = source[key];
      if (typeof value === "string") {
        if (!computedHasVar && value.includes("var(")) computedHasVar = true;
        if (!computedHasWideKeyword && isCssWideKeywordValue(value)) computedHasWideKeyword = true;
        if (key === "border" || RUNTIME_BORDER_SIDES[key] || value.includes("var(") && RUNTIME_SHORTHAND_KEYS.has(key)) {
          const keys = applyRuntimeShorthand(computed, key, resolveColorMix(substituteVars(value, vars)), key === "font" ? shorthandFontContext(node) : null);
          if (keys) {
            if (trackImportant) for (const name of keys) addImportant(name);
            continue;
          }
        }
      }
      computed[key] = value;
      if (trackImportant) addImportant(key);
    }
  };
  let hasColorDeclaration = false;
  const uaStyle = uaStyleFor(node.tagName, node.attrs);
  if (Object.prototype.hasOwnProperty.call(uaStyle, "color")) hasColorDeclaration = true;
  applyEntries(uaStyle);
  for (const rule of matched) {
    if (rule.important) continue;
    if (rule.style && Object.prototype.hasOwnProperty.call(rule.style, "color")) hasColorDeclaration = true;
    applyEntries(rule.style, false, null);
  }
  if (node.baseStyle) {
    if (Object.prototype.hasOwnProperty.call(node.baseStyle, "color")) hasColorDeclaration = true;
    applyEntries(node.baseStyle);
  }
  if (Object.prototype.hasOwnProperty.call(inline, "color")) hasColorDeclaration = true;
  applyEntries(inline);
  for (const rule of matched) {
    if (!rule.important) continue;
    if (rule.style && Object.prototype.hasOwnProperty.call(rule.style, "color")) hasColorDeclaration = true;
    applyEntries(rule.style, true, null);
  }
  if (important) for (const key in inline) important.delete(key);
  const rawColorDeclaration = computed.color;
  const inheritsColor = !hasColorDeclaration || /^(inherit|unset|revert|revert-layer)$/i.test(String(rawColorDeclaration == null ? "" : rawColorDeclaration).trim());
  if (computedHasWideKeyword) resolveCssWideKeywords(computed, parentComputed);
  const currentColor = typeof computed.color === "string" && computed.color.trim() && !/^currentcolor$/i.test(computed.color.trim()) ? computed.color.trim() : INITIAL_STYLE.color;
  let currentColorRaw = null;
  for (const key of COLOR_VALUE_KEYS) {
    const value = computed[key];
    if (value == null) continue;
    if (containsCurrentColor(value)) {
      if (!currentColorRaw) currentColorRaw = {};
      currentColorRaw[key] = value;
      computed[key] = resolveCurrentColor(value, currentColor);
    }
  }
  Object.defineProperty(computed, "important", { value: important || EMPTY_IMPORTANT_SET, enumerable: false, configurable: true });
  Object.defineProperty(computed, "_inheritsColor", { value: inheritsColor, enumerable: false, configurable: true });
  if (currentColorRaw) Object.defineProperty(computed, "_currentColorRaw", { value: currentColorRaw, enumerable: false, configurable: true });
  if (elementVars) {
    if (computedHasVar) applyElementVariables(computed, elementVars);
    Object.defineProperty(computed, "_vars", { value: elementVars, enumerable: false, configurable: true });
  }
  const stale = node._computedStale;
  if (stale && sameComputedStyle(computed, stale)) {
    node._computedStale = null;
    node._computed = stale;
    node._computedTouched = true;
    syncCssAnimations(node, stale);
    return stale;
  }
  node._computedStale = null;
  node._computed = computed;
  node._computedTouched = true;
  syncCssAnimations(node, computed);
  return computed;
}
function defineEventField(event, name, value) {
  if (globalThis.__typoraDisableDispatchFastPath !== true) {
    const proto = Object.getPrototypeOf(event);
    if (proto === Object.prototype || proto === null) {
      try {
        event[name] = value;
        return;
      } catch {
      }
    }
  }
  try {
    Object.defineProperty(event, name, { value, configurable: true, writable: true, enumerable: true });
  } catch {
  }
}
var uiImgLoadBridge = null;
var IMG_URL_PROMISE_CACHE = /* @__PURE__ */ new Map();
var IMG_READBACK_STATE = /* @__PURE__ */ new WeakMap();
var IMG_URL_CACHE_LIMIT = 512;
function setUiImgLoadBridge(fn) {
  const prev = uiImgLoadBridge;
  uiImgLoadBridge = typeof fn === "function" ? fn : null;
  IMG_URL_PROMISE_CACHE.clear();
  return prev;
}
function imgStateOf(node) {
  let st = IMG_READBACK_STATE.get(node);
  if (!st) {
    st = { complete: true, naturalWidth: 0, naturalHeight: 0, currentSrc: "", loadingSrc: "", loadSeq: 0 };
    IMG_READBACK_STATE.set(node, st);
  }
  return st;
}
function resetImgReadback(node) {
  const st = imgStateOf(node);
  st.loadSeq += 1;
  st.loadingSrc = "";
  st.complete = true;
  st.naturalWidth = 0;
  st.naturalHeight = 0;
  st.currentSrc = "";
}
function sharedImgLoadPromise(url) {
  let p = IMG_URL_PROMISE_CACHE.get(url);
  if (p) return p;
  try {
    p = Promise.resolve(uiImgLoadBridge(url)).then(
      (r) => r && typeof r === "object" ? r : null,
      () => null
    );
  } catch {
    p = Promise.resolve(null);
  }
  if (IMG_URL_PROMISE_CACHE.size >= IMG_URL_CACHE_LIMIT) {
    const oldest = IMG_URL_PROMISE_CACHE.keys().next();
    if (!oldest.done) IMG_URL_PROMISE_CACHE.delete(oldest.value);
  }
  IMG_URL_PROMISE_CACHE.set(url, p);
  return p;
}
function startImgLoad(node, url, force = true) {
  if (!uiImgLoadBridge) return;
  const st = imgStateOf(node);
  if (!force && st.loadingSrc === url) return;
  st.loadSeq += 1;
  const seq = st.loadSeq;
  st.complete = false;
  st.naturalWidth = 0;
  st.naturalHeight = 0;
  st.currentSrc = "";
  if (!url) {
    st.loadingSrc = "";
    st.complete = true;
    return;
  }
  st.loadingSrc = url;
  sharedImgLoadPromise(url).then((result) => {
    const cur = IMG_READBACK_STATE.get(node);
    if (!cur || cur.loadSeq !== seq || !node.attrs || node.attrs.src !== url) return;
    cur.loadingSrc = "";
    if (result) {
      cur.complete = true;
      cur.naturalWidth = Number(result.naturalWidth ?? result.width) || 0;
      cur.naturalHeight = Number(result.naturalHeight ?? result.height) || 0;
      let cs = url;
      try {
        const im = result.image;
        if (im && im.currentSrc) cs = String(im.currentSrc);
        else if (im && im.src) cs = String(im.src);
      } catch {
      }
      cur.currentSrc = cs;
      node.dispatchEvent({ type: "load", bubbles: false });
    } else {
      cur.complete = true;
      cur.naturalWidth = 0;
      cur.naturalHeight = 0;
      cur.currentSrc = "";
      node.dispatchEvent({ type: "error", bubbles: false });
    }
  });
}
function hydrateImgLoadsUnder(root) {
  if (!root || !uiImgLoadBridge) return;
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if (node.nodeType === 1 && node.tagName === "IMG") {
      const src = node.attrs && node.attrs.src ? String(node.attrs.src) : "";
      const st = IMG_READBACK_STATE.get(node);
      if (src && (!st || !st.complete && st.loadingSrc !== src)) startImgLoad(node, src, false);
    }
    for (const child of node._children || []) stack.push(child);
  }
}
var UINode = class _UINode {
  constructor(type = "div", options = {}) {
    this.tagName = String(type).toUpperCase();
    this.nodeType = this.tagName === "#TEXT" ? 3 : 1;
    this.id = options.id || "";
    this.role = options.role || null;
    this.attrs = { ...options.attrs || {} };
    this.data = { ...options.data || {} };
    this._classes = new Set(options.class ? String(options.class).split(/\s+/) : []);
    this.style = new Style(this);
    this.classList = new ClassList(this);
    this._children = [];
    this.parentElement = null;
    this._text = options.text || "";
    this._hidden = !!options.hidden;
    this.dirty = { layout: true, paint: true };
    this.layout = { x: 0, y: 0, w: 0, h: 0 };
    this._listeners = /* @__PURE__ */ new Map();
    this._clip = false;
    this._focused = false;
    this._focusVisible = false;
    this._computed = null;
    this._computedStale = null;
    this._computedTouched = false;
    this._bootRuleKeys = null;
    this.baseStyle = null;
    this._frame = null;
    if (this.tagName === "IMG" && this.attrs.src) startImgLoad(this, String(this.attrs.src));
  }
  get nodeName() {
    return this.tagName;
  }
  /** Internal generated box marker (`::before` / `::after`); layout & paint read it. */
  get pseudo() {
    return this._pseudo || "";
  }
  /** `img.src = url` is a property in the DOM; the painter draws from `attrs`. */
  get src() {
    return this.attrs.src || "";
  }
  set src(value) {
    this.attrs.src = String(value == null ? "" : value);
    notePseudoAttrChange(this);
    recordStyleMutation(this, "src", "self");
    this.markDirty("layout");
    if (this.tagName === "IMG") startImgLoad(this, this.attrs.src);
  }
  get complete() {
    if (this.tagName !== "IMG") return void 0;
    const st = IMG_READBACK_STATE.get(this);
    return st ? st.complete : !(this.attrs && this.attrs.src);
  }
  get naturalWidth() {
    if (this.tagName !== "IMG") return void 0;
    const st = IMG_READBACK_STATE.get(this);
    return st ? st.naturalWidth : 0;
  }
  get naturalHeight() {
    if (this.tagName !== "IMG") return void 0;
    const st = IMG_READBACK_STATE.get(this);
    return st ? st.naturalHeight : 0;
  }
  get currentSrc() {
    if (this.tagName !== "IMG") return void 0;
    const st = IMG_READBACK_STATE.get(this);
    return st ? st.currentSrc : "";
  }
  get ownerDocument() {
    if (this._ownerDocument) return this._ownerDocument;
    let node = this;
    while (node.parentElement) node = node.parentElement;
    return node._ownerDocument || null;
  }
  /** Real DOM children: text nodes and generated boxes are not elements. */
  get children() {
    return this._children.filter((child) => child.nodeType === 1 && !child._pseudo);
  }
  /** Real DOM childNodes: everything the document holds, generated boxes aside. */
  get childNodes() {
    return this._children.filter((child) => !child._pseudo);
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] || null;
  }
  get firstElementChild() {
    return this._children.find((child) => child.nodeType === 1 && !child._pseudo) || null;
  }
  get lastElementChild() {
    for (let index = this._children.length - 1; index >= 0; index--) {
      if (this._children[index].nodeType === 1 && !this._children[index]._pseudo) return this._children[index];
    }
    return null;
  }
  get childElementCount() {
    return this.children.length;
  }
  get nextElementSibling() {
    const parent = this.parentElement;
    if (!parent) return null;
    const index = parent._children.indexOf(this);
    for (let cursor = index + 1; cursor < parent._children.length; cursor++) {
      if (parent._children[cursor].nodeType === 1 && !parent._children[cursor]._pseudo) return parent._children[cursor];
    }
    return null;
  }
  get previousElementSibling() {
    return previousElementSibling(this);
  }
  get className() {
    return this.classList.value;
  }
  set className(value) {
    this.classList.value = value;
  }
  get id() {
    return this._id || "";
  }
  set id(value) {
    const next = value == null ? "" : String(value);
    if (this._id === next) return;
    this._id = next;
    notePseudoAttrChange(this);
    clearRuleCandidateCache(this);
    invalidateSelectorCache();
    if (this.dirty) {
      recordStyleMutation(this, "id", STYLE_CHANGE_INVALIDATES_ANCESTORS ? "parent" : "subtree");
      this.markDirty("style");
      this.markDirty("layout");
    }
  }
  get title() {
    return this.attrs.title ?? "";
  }
  set title(value) {
    this.attrs.title = String(value ?? "");
    notePseudoAttrChange(this);
  }
  /** `input/button.type` reflects the attribute (ASCII lowercase), like the DOM IDL. */
  get type() {
    const stored = this.attrs ? this.attrs.type : void 0;
    if (stored != null) return String(stored).toLowerCase();
    const tag = String(this.tagName || "").toLowerCase();
    if (tag === "button") return "submit";
    if (tag === "input") return "text";
    if (tag === "select") return "select-one";
    if (tag === "textarea") return "textarea";
    return "";
  }
  set type(value) {
    const next = String(value ?? "").toLowerCase();
    if (this.attrs.type === next) return;
    this.attrs.type = next;
    notePseudoAttrChange(this);
    if (this.dirty) {
      recordStyleMutation(this, "type", STYLE_CHANGE_INVALIDATES_ANCESTORS ? "parent" : "subtree");
      this.markDirty("style");
      this.markDirty("layout");
    }
  }
  /** `input.checked` reflects the attribute, like the DOM property. */
  get checked() {
    return this.attrs.checked != null && this.attrs.checked !== "false";
  }
  set checked(value) {
    if (value) this.attrs.checked = "true";
    else delete this.attrs.checked;
    notePseudoAttrChange(this);
    this.markDirty("paint");
  }
  get disabled() {
    return !!this.attrs.disabled;
  }
  set disabled(value) {
    this.attrs.disabled = !!value;
    notePseudoAttrChange(this);
    this.markDirty("paint");
  }
  get tabIndex() {
    const attrs = this.attrs || {};
    const explicit = attrs.tabindex ?? attrs.tabIndex;
    if (explicit != null) {
      const parsed = Number(explicit);
      return Number.isFinite(parsed) ? Math.trunc(parsed) : -1;
    }
    const tag = String(this.tagName || "").toLowerCase();
    if (tag === "button" || tag === "input" || tag === "select" || tag === "textarea") return 0;
    return -1;
  }
  set tabIndex(value) {
    const next = Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : 0;
    this.attrs.tabindex = next;
    delete this.attrs.tabIndex;
    notePseudoAttrChange(this);
  }
  // Reading geometry forces a synchronous layout, like a browser does.
  // clientWidth/clientHeight are the padding box, offsetWidth/offsetHeight the
  // border box (CSSOM View); games size canvases from clientWidth.
  get clientWidth() {
    flushLayout();
    const b = clientBorderInsets(this);
    return Math.round(Math.max(0, this.layout.w - (b.left + b.right)));
  }
  get clientHeight() {
    flushLayout();
    const b = clientBorderInsets(this);
    return Math.round(Math.max(0, this.layout.h - (b.top + b.bottom)));
  }
  get clientLeft() {
    flushLayout();
    return clientBorderInsets(this).left;
  }
  get clientTop() {
    flushLayout();
    return clientBorderInsets(this).top;
  }
  get offsetWidth() {
    flushLayout();
    return Math.round(this.layout.w);
  }
  get offsetHeight() {
    flushLayout();
    return Math.round(this.layout.h);
  }
  get scrollTop() {
    return this.data.scrollTop || 0;
  }
  // 滚动会改变「哪些元素在视口里」：绘制端按视口裁剪，必须重收一次清单，
  // 否则滚出去的旧内容不会消失、滚进来的新内容不会出现。
  // 先按内容范围钳住，`scrollTop = 9999` 不能把内容滚出天际。
  set scrollTop(value) {
    flushLayout();
    const max = Math.max(0, this.scrollHeight - this.clientHeight);
    const next = Math.max(0, Math.min(max, Number(value) || 0));
    if (next === this.scrollTop) return;
    this.data.scrollTop = next;
    markScrollOffsetDirty(this);
    this.dispatchEvent({ type: "scroll", bubbles: false });
  }
  get scrollLeft() {
    return this.data.scrollLeft || 0;
  }
  set scrollLeft(value) {
    flushLayout();
    const max = Math.max(0, this.scrollWidth - this.clientWidth);
    const next = Math.max(0, Math.min(max, Number(value) || 0));
    if (next === this.scrollLeft) return;
    this.data.scrollLeft = next;
    markScrollOffsetDirty(this);
    this.dispatchEvent({ type: "scroll", bubbles: false });
  }
  get scrollWidth() {
    flushLayout();
    return Math.max(this.clientWidth, contentExtent(this).right - this.layout.x - this.clientLeft);
  }
  get scrollHeight() {
    flushLayout();
    const contentBottom = contentExtent(this, false).bottom - this.layout.y - this.clientTop;
    const style = layoutStyleOf(this);
    const overflowY = String(style.overflowY || style.overflow || "visible").trim().toLowerCase();
    let padBottom = 0;
    if (isScrollContainer(style) || overflowY === "hidden") {
      if (this._frame && Number.isFinite(Number(this._frame.paddingBottom))) {
        padBottom = Number(this._frame.paddingBottom);
      } else {
        const fontPx = Number.parseFloat(String(style.fontSize || 16)) || 16;
        const parentW = this.parentElement && this.parentElement.layout ? Number(this.parentElement.layout.w) : 0;
        const refWidth = Number.isFinite(parentW) && parentW > 0 ? parentW : this.layout.w;
        padBottom = Number(lengthPx(style.paddingBottom, refWidth, fontPx)) || 0;
      }
    }
    return Math.max(this.clientHeight, contentBottom + padBottom);
  }
  scrollTo(options, y) {
    if (options && typeof options === "object") {
      if (options.left != null) this.scrollLeft = options.left;
      if (options.top != null) this.scrollTop = options.top;
    } else {
      this.scrollLeft = options;
      if (y != null) this.scrollTop = y;
    }
  }
  scrollBy(options, y) {
    if (options && typeof options === "object") {
      if (options.left != null) this.scrollLeft = this.scrollLeft + Number(options.left);
      if (options.top != null) this.scrollTop = this.scrollTop + Number(options.top);
    } else {
      this.scrollLeft = this.scrollLeft + Number(options || 0);
      if (y != null) this.scrollTop = this.scrollTop + Number(y);
    }
  }
  scrollIntoView() {
    for (let parent = this.parentElement; parent; parent = parent.parentElement) {
      const style = layoutStyleOf(parent);
      if (!isScrollContainer(style)) continue;
      const top = this.layout.y - parent.layout.y - parent.clientTop;
      const left = this.layout.x - parent.layout.x - parent.clientLeft;
      if (top < parent.scrollTop) parent.scrollTop = top;
      else if (top + this.layout.h > parent.scrollTop + parent.clientHeight) {
        parent.scrollTop = top + this.layout.h - parent.clientHeight;
      }
      if (left < parent.scrollLeft) parent.scrollLeft = left;
      else if (left + this.layout.w > parent.scrollLeft + parent.clientWidth) {
        parent.scrollLeft = left + this.layout.w - parent.clientWidth;
      }
    }
  }
  get dataset() {
    const node = this;
    return new Proxy({}, {
      get(_target, prop) {
        if (typeof prop !== "string") return void 0;
        const value = node.attrs["data-" + camelToKebab(prop)];
        return value == null ? void 0 : String(value);
      },
      set(_target, prop, value) {
        node.setAttribute("data-" + camelToKebab(String(prop)), value);
        return true;
      },
      has(_target, prop) {
        return typeof prop === "string" && "data-" + camelToKebab(prop) in node.attrs;
      },
      ownKeys() {
        return Object.keys(node.attrs).filter((key) => key.startsWith("data-")).map((key) => key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase()));
      },
      getOwnPropertyDescriptor() {
        return { configurable: true, enumerable: true, writable: true };
      }
    });
  }
  get textContent() {
    if (this.nodeType === 3) return this._text;
    const kids = this._children.filter((child) => !child._pseudo);
    if (!kids.length) return this._text;
    return this._text + kids.map((child) => child.textContent).join("");
  }
  set textContent(value) {
    const text = String(value ?? "");
    if (this.nodeType === 3) {
      if (this._text === text) return;
    } else if (this._children.length === 1) {
      const only = this._children[0];
      if (only.nodeType === 3 && !only._pseudo && only._text === text) return;
      if (only.nodeType === 3 && !only._pseudo && textWidthHook) {
        const lines = Array.isArray(this.lines) ? this.lines : [];
        const style = layoutStyleOf(this);
        const whiteSpace = String(style.whiteSpace || "normal").toLowerCase();
        if (lines.length === 1 && !/[\r\n]/.test(text) && !/[\r\n]/.test(only._text) && !whiteSpace.includes("pre")) {
          try {
            const fast = globalThis.__typoraDisableTextContentFastPath !== true;
            const probe = globalThis.__typoraTextUpdateProbe;
            const cached = fast ? this._textWidthCache : null;
            const cacheUsable = !!(cached && cached.style === style && cached.text === only._text);
            let before;
            if (cacheUsable) {
              before = cached.metrics;
              if (probe && typeof probe === "object") probe.cachedOldMeasurements = (probe.cachedOldMeasurements || 0) + 1;
            } else {
              before = textWidthHook(this, only._text);
              if (probe && typeof probe === "object") probe.measureCalls = (probe.measureCalls || 0) + 1;
            }
            const after = textWidthHook(this, text);
            if (probe && typeof probe === "object") probe.measureCalls = (probe.measureCalls || 0) + 1;
            if (before && after && Number.isFinite(before.width) && Number.isFinite(after.width) && Math.abs(before.width - after.width) < 0.01 && Math.abs((before.normalLineHeight || 0) - (after.normalLineHeight || 0)) < 0.01) {
              const hadOtherSource = !!(this._styleSource || this.dirty && this.dirty.layout || this._paintSource && !this._paintTextSource);
              only._text = text;
              this.lines = [{ ...lines[0], text, end: text.length }];
              recordTextMutation(this);
              this.markDirty("paint");
              const skipInvalidate = fast && !TEXT_CONTENT_INVALIDATES_COMPUTED;
              if (skipInvalidate) {
                this._textWidthCache = { style, text, metrics: after };
                if (!hadOtherSource) this._paintTextSource = true;
              } else {
                this.invalidateComputed();
                this._textWidthCache = null;
              }
              if (probe && typeof probe === "object") {
                if (fast) probe.fastUpdates = (probe.fastUpdates || 0) + 1;
                if (skipInvalidate) probe.invalidationSkipped = (probe.invalidationSkipped || 0) + 1;
              }
              return;
            }
          } catch {
          }
        }
      }
    }
    const onlyTextChild = this.nodeType === 1 && this._children.length === 1 && this._children[0].nodeType === 3 && !this._children[0]._pseudo;
    if (onlyTextChild && globalThis.__typoraDisableTextReplaceNoInvalidate !== true) {
      const old = this._children[0];
      old.parentElement = null;
      this._children.length = 0;
      this._textWidthCache = null;
      this._paintTextSource = false;
      this._text = "";
      if (text !== "") {
        const node = new _UINode("#text");
        node._text = text;
        node.parentElement = this;
        this._children.push(node);
      }
      recordTextMutation(this);
      this.markDirtyAggregate("layout");
      if (this._children.length) this._children[0].markDirtySource("layout");
      else this.markDirtySource("layout");
      if (TEXT_CONTENT_INVALIDATES_COMPUTED) {
        this.invalidateComputed();
        this.invalidateAncestorComputed();
      }
      this.markDirty("paint");
      return;
    }
    this._textWidthCache = null;
    this._paintTextSource = false;
    if (this._children.some((child) => child.nodeType !== 3)) invalidateSelectorCache();
    for (const child of this._children) {
      if (child.nodeType !== 3) recordStructureMutation(this, child, "remove");
      child.parentElement = null;
    }
    this._children.length = 0;
    if (this.nodeType === 3) {
      this._text = text;
    } else {
      this._text = "";
      if (text !== "") {
        const node = new _UINode("#text");
        node._text = text;
        this.appendChild(node);
      }
    }
    recordTextMutation(this);
    this.markDirty("paint");
    this.invalidateComputed();
  }
  get innerHTML() {
    return this.textContent;
  }
  set innerHTML(html) {
    if (observerOverflowFixDisabled() || treeMutationDisabled()) {
      this.textContent = "";
      for (const node of parseFragment(html)) this.appendChild(node);
      return;
    }
    const previous = [];
    for (const child of this._children) {
      if (child.nodeType !== 3) previous.push(child);
    }
    TREE_MUTATION_SUSPEND += 1;
    try {
      this.textContent = "";
      for (const node of parseFragment(html)) this.appendChild(node);
    } finally {
      TREE_MUTATION_SUSPEND -= 1;
    }
    for (const child of previous) {
      pushTreeMutation("structure", this, { parent: this, child, op: "remove" });
    }
    pushTreeMutation("structure", this, { parent: this, child: null, op: "rebuild" });
    pushTreeMutation("text", this, { scope: "self" });
  }
  get innerText() {
    return this.textContent;
  }
  set innerText(value) {
    this.textContent = value;
  }
  get hidden() {
    return this._hidden;
  }
  set hidden(value) {
    const next = !!value;
    if (this._hidden !== next) {
      this._hidden = next;
      if (next) this.attrs.hidden = "";
      else delete this.attrs.hidden;
      notePseudoAttrChange(this);
      recordStyleMutation(this, "hidden", STYLE_CHANGE_INVALIDATES_ANCESTORS ? "parent" : "subtree");
      this.markDirty("layout");
      this.invalidateComputed();
      if (STYLE_CHANGE_INVALIDATES_ANCESTORS) this.invalidateAncestorComputed();
    }
  }
  /**
   * Does this node take part in layout? `display: none` (and the `hidden`
   * attribute) take it out; `visibility: hidden` does not — the box keeps its
   * geometry and only stops painting, so layout and measurement must still see
   * it. Conflating the two collapsed every `visibility: hidden` spacer.
   */
  get visible() {
    if (this.hidden) return false;
    return String(layoutStyleOf(this).display) !== "none";
  }
  /** Does this node paint? A hidden-but-present box still occupies space. */
  get painted() {
    if (this.hidden) return false;
    const style = layoutStyleOf(this);
    if (String(style.display) === "none") return false;
    return String(style.visibility || "visible") !== "hidden";
  }
  appendChild(child) {
    if (!child) return child;
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    this._children.push(child);
    recordStructureMutation(this, child, "insert");
    this.markDirtyAggregate("layout");
    child.markDirtySource("layout");
    if (child.nodeType !== 3) invalidateSelectorCache();
    if (APPEND_INVALIDATES_COMPUTED) {
      this.invalidateComputed();
      this.invalidateAncestorComputed();
    }
    return child;
  }
  insertBefore(child, reference) {
    if (!reference) return this.appendChild(child);
    const index = this._children.indexOf(reference);
    if (index < 0) return this.appendChild(child);
    if (child.parentElement) child.parentElement.removeChild(child);
    const firstBeforeInsert = firstElementChildOfElement(this);
    child.parentElement = this;
    this._children.splice(index, 0, child);
    if (child.nodeType !== 3) invalidateSelectorCache();
    if (FIRST_CHILD_ONLY_STRUCTURE) {
      recordStructureMutation(this, child, "insert");
      this.markDirtyAggregate("layout");
      child.markDirtySource("layout");
      const firstAfter = firstElementChildOfElement(this);
      if (firstBeforeInsert && firstBeforeInsert !== child && firstAfter !== firstBeforeInsert) firstBeforeInsert.markDirty("style");
      return child;
    }
    recordStructureMutation(this, child, "insert");
    this.markDirtyAggregate("layout");
    child.markDirtySource("layout");
    if (STRUCTURE_INVALIDATES_COMPUTED) {
      this.invalidateComputed();
      this.invalidateAncestorComputed();
    }
    return child;
  }
  removeChild(child) {
    const index = this._children.indexOf(child);
    if (index >= 0) {
      const wasFirstElement = child && child.nodeType === 1 && !child._pseudo && firstElementChildOfElement(this) === child;
      this._children.splice(index, 1);
      child.parentElement = null;
      recordStructureMutation(this, child, "remove", index);
      this.markDirtyAggregate("layout");
      DIRTY_AGGREGATE_ROOTS.add(this);
      MUTATION_EPOCH += 1;
      if (child.nodeType !== 3) invalidateSelectorCache();
      if (FIRST_CHILD_ONLY_STRUCTURE) {
        if (wasFirstElement) {
          const firstAfter = firstElementChildOfElement(this);
          if (firstAfter) firstAfter.markDirty("style");
        }
      } else if (STRUCTURE_INVALIDATES_COMPUTED) {
        this.invalidateComputed();
        this.invalidateAncestorComputed();
      }
    }
    return child;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node == null) continue;
      this.appendChild(typeof node === "string" ? new _UINode("#text", { text: node }) : node);
    }
  }
  prepend(...nodes) {
    const reference = this.firstChild;
    for (const node of nodes) {
      if (node == null) continue;
      this.insertBefore(typeof node === "string" ? new _UINode("#text", { text: node }) : node, reference);
    }
  }
  /* ---- Element.insertAdjacent* / before / after / replaceWith ---- */
  /** Where insertAdjacent* inserts, in the same terms insertBefore uses. */
  _adjacentPoint(position) {
    const where = String(position == null ? "" : position).trim().toLowerCase();
    const parent = this.parentElement;
    if (where === "beforebegin") return parent ? { parent, reference: this } : null;
    if (where === "afterbegin") return { parent: this, reference: this._children[0] || null };
    if (where === "beforeend") return { parent: this, reference: null };
    if (where === "afterend") {
      if (!parent) return null;
      const index = parent._children.indexOf(this);
      return { parent, reference: parent._children[index + 1] || null };
    }
    return null;
  }
  insertAdjacentElement(position, element) {
    const point = this._adjacentPoint(position);
    if (!point || !element || element.nodeType == null) return null;
    point.parent.insertBefore(element, point.reference);
    return element;
  }
  insertAdjacentText(position, text) {
    return this.insertAdjacentElement(position, new _UINode("#text", { text: String(text == null ? "" : text) }));
  }
  insertAdjacentHTML(position, markup) {
    const point = this._adjacentPoint(position);
    if (!point) return;
    const holder = new _UINode("div");
    holder.innerHTML = String(markup == null ? "" : markup);
    for (const child of [...holder._children]) point.parent.insertBefore(child, point.reference);
  }
  before(...nodes) {
    const parent = this.parentElement;
    if (!parent) return;
    for (const node of nodes) {
      if (node == null) continue;
      parent.insertBefore(typeof node === "string" ? new _UINode("#text", { text: node }) : node, this);
    }
  }
  after(...nodes) {
    const parent = this.parentElement;
    if (!parent) return;
    const index = parent._children.indexOf(this);
    const reference = parent._children[index + 1] || null;
    for (const node of nodes) {
      if (node == null) continue;
      parent.insertBefore(typeof node === "string" ? new _UINode("#text", { text: node }) : node, reference);
    }
  }
  replaceWith(...nodes) {
    const parent = this.parentElement;
    if (!parent) return;
    const index = parent._children.indexOf(this);
    const reference = parent._children[index + 1] || null;
    for (const node of nodes) {
      if (node == null) continue;
      parent.insertBefore(typeof node === "string" ? new _UINode("#text", { text: node }) : node, reference);
    }
    this.remove();
  }
  /**
   * Web Animations API (P0). Animations are advanced by tickAnimations(now),
   * which the host calls from its rAF loop; this node only owns the objects.
   */
  getAnimations() {
    return activeAnimationsOf(this);
  }
  animate(keyframes, options) {
    return createAnimation(this, keyframes, options);
  }
  getRootNode() {
    let current = this;
    while (current.parentElement) current = current.parentElement;
    return current;
  }
  /**
   * Lit renders into a shadow root. Emulating one would put every child one box
   * deeper and change the geometry, so the host itself plays the root.
   */
  attachShadow() {
    this._shadowRoot = this;
    return this;
  }
  get shadowRoot() {
    return this._shadowRoot || null;
  }
  replaceChildren(...nodes) {
    for (const child of [...this._children]) this.removeChild(child);
    this.append(...nodes);
  }
  remove() {
    if (this.parentElement) this.parentElement.removeChild(this);
    cancelAnimationsFor(this);
  }
  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentElement;
    }
    return false;
  }
  setAttribute(name, value) {
    const key = String(name);
    if (key === "class") {
      this.className = value;
      return;
    }
    if (key === "id") this.id = String(value);
    else {
      this.attrs[key] = value;
      if (key === "hidden") this.hidden = true;
    }
    notePseudoAttrChange(this);
    if (key.startsWith("data-") && !ATTRIBUTE_NAMES.has(key)) return;
    recordStyleMutation(this, key, STYLE_CHANGE_INVALIDATES_ANCESTORS ? "parent" : "subtree");
    this.markDirty("style");
    this.markDirty("layout");
    if (key === "src" && this.tagName === "IMG") startImgLoad(this, this.attrs.src == null ? "" : String(this.attrs.src));
  }
  getAttribute(name) {
    if (name === "id") return this.id;
    if (name === "class") return this.className;
    return this.attrs[name];
  }
  getAttributeNames() {
    return Object.keys(this.attrs);
  }
  hasAttribute(name) {
    return this.getAttribute(name) !== void 0;
  }
  removeAttribute(name) {
    if (name === "id") this.id = "";
    else if (name === "class") this.className = "";
    else {
      delete this.attrs[name];
      if (String(name) === "src" && this.tagName === "IMG") resetImgReadback(this);
      if (name === "tabindex" || name === "tabIndex") {
        delete this.attrs.tabindex;
        delete this.attrs.tabIndex;
      }
      if (name === "hidden") this.hidden = false;
    }
    notePseudoAttrChange(this);
    if (String(name).startsWith("data-") && !ATTRIBUTE_NAMES.has(String(name))) return;
    recordStyleMutation(this, String(name), STYLE_CHANGE_INVALIDATES_ANCESTORS ? "parent" : "subtree");
    if (LEGACY_LAYOUT_CLASSIFICATION) {
      this.markDirty("paint");
      this.invalidateComputed();
      if (STYLE_CHANGE_INVALIDATES_ANCESTORS) this.invalidateAncestorComputed();
    } else {
      this.markDirty("style");
      this.markDirty("layout");
    }
  }
  toggleAttribute(name, force) {
    const on = force === void 0 ? !this.hasAttribute(name) : !!force;
    if (on) this.setAttribute(name, "");
    else this.removeAttribute(name);
    return on;
  }
  querySelector(selector) {
    const text = String(selector);
    if (isSimpleCachedSelector(text)) {
      const probe = globalThis.__typoraQueryProbe;
      if (probe) probe.calls = (probe.calls || 0) + 1;
      return scanSimpleSelector(this, text.trim(), true);
    }
    return this.querySelectorAll(text)[0] || null;
  }
  querySelectorAll(selector) {
    const text = String(selector);
    const probe = globalThis.__typoraQueryProbe;
    if (probe) probe.calls = (probe.calls || 0) + 1;
    if (isSimpleCachedSelector(text)) return scanSimpleSelector(this, text.trim(), false);
    const found = [];
    if (probe) probe.scanCalls = (probe.scanCalls || 0) + 1;
    const visit = (node) => {
      for (const child of node._children) {
        if (probe) probe.scanNodes = (probe.scanNodes || 0) + 1;
        if (matches(child, text)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  matches(selector) {
    return matches(this, selector);
  }
  closest(selector) {
    let node = this;
    while (node) {
      if (node.nodeType === 1 && matches(node, selector)) return node;
      node = node.parentElement;
    }
    return null;
  }
  /** Deep copy, attributes and inline style included (DOM `cloneNode`). */
  cloneNode(deep = false) {
    const copy = new _UINode(this.nodeType === 3 ? "#text" : String(this.tagName).toLowerCase(), {
      id: this.id,
      role: this.role,
      attrs: { ...this.attrs },
      data: { ...this.data },
      class: this.className,
      text: this._text,
      hidden: this._hidden
    });
    Object.assign(copy.style._values, this.style._values);
    if (this._bootRuleKeys) copy._bootRuleKeys = new Set(this._bootRuleKeys);
    if (deep) {
      for (const child of this._children) {
        if (child._pseudo) continue;
        copy.appendChild(child.cloneNode(true));
      }
    }
    return copy;
  }
  addEventListener(type, handler, options) {
    if (typeof handler !== "function") return;
    const signal = options && typeof options === "object" ? options.signal : null;
    if (signal && signal.aborted) return;
    if (!this._listeners.has(type)) this._listeners.set(type, /* @__PURE__ */ new Set());
    const once = !!(options && typeof options === "object" && options.once);
    const record = { handler, once };
    this._listeners.get(type).add(record);
    if (signal && typeof signal.addEventListener === "function") {
      try {
        signal.addEventListener("abort", () => {
          this._listeners.get(type)?.delete(record);
        }, { once: true });
      } catch {
      }
    }
  }
  removeEventListener(type, handler) {
    const records = this._listeners.get(type);
    if (!records) return;
    for (const record of [...records]) {
      if (record.handler === handler) records.delete(record);
    }
  }
  /**
   * Dispatch with the browser contract: `target` stays the dispatching node,
   * `currentTarget` walks the ancestors, `stopPropagation` ends the walk,
   * `preventDefault` is reported back through the return value, and
   * `{ once: true }` removes the listener before it runs a second time.
   *
   * The event object is the caller's own: a real `Event` instance cannot have its
   * read-only fields assigned, so they are redefined as own properties — that is
   * how a handler can still see `event.target` and `defaultPrevented`.
   */
  dispatchEvent(event) {
    const evt = event && typeof event === "object" ? event : { type: String(event) };
    if (!evt.type) return true;
    if (evt.type === "keydown") noteKeyboardInput();
    if (evt.target == null) defineEventField(evt, "target", this);
    if (typeof evt.preventDefault !== "function") {
      evt.preventDefault = function() {
        defineEventField(evt, "defaultPrevented", true);
      };
    }
    if (typeof evt.stopPropagation !== "function") {
      evt.stopPropagation = function() {
        evt.cancelBubble = true;
        evt.propagationStopped = true;
      };
    }
    const bubbles = evt.bubbles !== false;
    const fastDispatch = globalThis.__typoraDisableDispatchFastPath !== true;
    let node = this;
    let lastNode = node;
    let stopped = false;
    while (node && !stopped) {
      lastNode = node;
      const listenerSet = node._listeners.get(evt.type);
      if (fastDispatch && (!listenerSet || listenerSet.size === 0)) {
        const onHandler = node["on" + evt.type];
        if (typeof onHandler !== "function") {
          if (!bubbles) break;
          node = node.parentElement;
          continue;
        }
        defineEventField(evt, "currentTarget", node);
        onHandler.call(node, evt);
        if (evt.cancelBubble || evt.propagationStopped) stopped = true;
      } else {
        defineEventField(evt, "currentTarget", node);
        const records = [...listenerSet || []];
        for (const record of records) {
          const handler = typeof record === "function" ? record : record.handler;
          if (typeof handler !== "function") continue;
          if (record && record.once) node.removeEventListener(evt.type, handler);
          handler.call(node, evt);
          if (evt.cancelBubble || evt.propagationStopped) {
            stopped = true;
            break;
          }
        }
        const onHandler = node["on" + evt.type];
        if (typeof onHandler === "function") {
          onHandler.call(node, evt);
          if (evt.cancelBubble || evt.propagationStopped) stopped = true;
        }
      }
      if (stopped) break;
      if (!bubbles) break;
      node = node.parentElement;
    }
    if (!stopped && bubbles && eventBubbleTail && globalThis.__typoraDisableDocumentDelegation !== true) {
      eventBubbleTail(evt, lastNode);
    }
    defineEventField(evt, "currentTarget", null);
    return !evt.defaultPrevented;
  }
  focus(options) {
    if (activeElementHook) activeElementHook(this);
    if (focusedNode && focusedNode !== this) focusedNode.blur();
    const explicit = options && typeof options === "object" && typeof options.focusVisible === "boolean" ? options.focusVisible : null;
    const visible = focusModalityDisabled() || (explicit != null ? explicit : focusInputModality === "keyboard" || isKeyboardTextEntry(this));
    const changed = !this._focused || !!this._focusVisible !== !!visible;
    this._focused = true;
    this._focusVisible = visible;
    focusedNode = this;
    if (changed) invalidateFocusStyles(this);
    this.dispatchEvent({ type: "focus", bubbles: false });
  }
  blur() {
    if (this._focused) {
      this._focused = false;
      this._focusVisible = false;
      if (focusedNode === this) focusedNode = null;
      invalidateFocusStyles(this);
      this.dispatchEvent({ type: "blur", bubbles: false });
    }
  }
  getBoundingClientRect() {
    if (!canSkipLayoutFlush(this)) flushLayout();
    return visualRectOf(this);
  }
  /**
   * CSSOM View getClientRects(): DOMRectList-like list of this element's border
   * boxes. The shim lays out one box per element, so a rendered element returns
   * a single rect identical to getBoundingClientRect(); elements that generate
   * no box (detached from the document, or hidden via display:none/hidden on
   * themselves or an ancestor) return an empty array-like list. Range has its
   * own empty stub and must not stand in for elements (PAT-36 follow-up).
   */
  getClientRects() {
    if (!this.ownerDocument) return [];
    if (!canSkipLayoutFlush(this)) flushLayout();
    for (let current = this; current; current = current.parentElement) {
      if (current.hidden) return [];
      const display = String(layoutStyleOf(current).display || "").trim().toLowerCase();
      if (display === "none") return [];
    }
    const rect = visualRectOf(this);
    if (!rect) return [];
    const list = [rect];
    Object.defineProperty(list, "item", {
      value(index) {
        const i = Number(index);
        return Number.isInteger(i) && i >= 0 && i < list.length ? list[i] : null;
      },
      enumerable: false,
      configurable: true
    });
    return list;
  }
  /** Invalidate cached computed styles for this subtree (cascade changed). */
  /**
   * 后代变化可能让祖先的匹配翻转（:has()、:empty 的祖先结果都取决于子树）：
   * 计算样式缓存只向下失效不够，祖先必须逐级清。类名/属性 setter 走
   * markDirty('style') 的聚合链已经向上清过，这条补结构变更的路径。
   */
  invalidateAncestorComputed() {
    for (let ancestor = this.parentElement; ancestor; ancestor = ancestor.parentElement) {
      ancestor._computed = null;
      ancestor._computedTouched = true;
    }
  }
  invalidateComputed() {
    if (this._computed == null && !this._computedTouched) return;
    if (this._computed != null) this._computedStale = this._computed;
    this._computed = null;
    this._computedTouched = true;
    for (const child of this._children) child.invalidateComputed();
  }
  /**
   * 精确类失效（无 :has/+~ 规则时）：只清受后代选择器主体命中的后代子树，
   * 其余后代仅在自身继承属性或自定义属性确实变化时才级联清除。
   */
  invalidateComputedForClassChange(changedClasses) {
    if (!CLASS_ANCESTOR_READY || STYLE_CHANGE_INVALIDATES_ANCESTORS || CLASS_ANCESTOR_WILDCARD) {
      this.invalidateComputed();
      return;
    }
    let subjects = null;
    for (const cls of changedClasses) {
      const list = CLASS_ANCESTOR_RULES.get(cls);
      if (!list || !list.length) continue;
      if (!subjects) subjects = /* @__PURE__ */ new Set();
      for (const selector of list) subjects.add(selector);
    }
    if (subjects) {
      const selectorList = [...subjects];
      const stack = [];
      for (const child of this._children || []) stack.push(child);
      while (stack.length) {
        const node = stack.pop();
        if (!node) continue;
        if (node.nodeType === 1 && !node._pseudo) {
          let hit = false;
          for (const selector of selectorList) {
            if (matches(node, selector)) {
              hit = true;
              break;
            }
          }
          if (hit) {
            node.invalidateComputed();
            continue;
          }
        }
        if (node._children && node._children.length) {
          for (const child of node._children) stack.push(child);
        }
      }
    }
    const prev = this._computed;
    if (prev == null) {
      this.invalidateComputed();
      return;
    }
    this._computedStale = prev;
    this._computed = null;
    this._computedTouched = true;
    const next = resolveComputedStyle(this, ACTIVE_RULES);
    if (next === prev) return;
    let inheritedChanged = false;
    for (const key of INHERITED_PROPS) {
      if (next[key] !== prev[key]) {
        inheritedChanged = true;
        break;
      }
    }
    if (!inheritedChanged) {
      const nextVars = next._vars;
      const prevVars = prev._vars;
      if (!!nextVars !== !!prevVars) inheritedChanged = true;
      else if (nextVars && !styleValueEquivalent(nextVars, prevVars)) inheritedChanged = true;
    }
    if (inheritedChanged) {
      for (const child of this._children) child.invalidateComputed();
    }
  }
  markDirty(kind = "paint", detail = null) {
    this.markDirtySource(kind, detail);
    if (this.parentElement) this.parentElement.markDirtyAggregate(kind);
  }
  /** 真正发生变化的节点：绘制端据此做增量刷新（只重算这些子树）。 */
  markDirtySource(kind = "paint", detail = null) {
    const pendingSkip = this._pendingAutoStyleSkip === true;
    this._pendingAutoStyleSkip = false;
    if (!pendingSkip && !treeMutationDisabled() && this.nodeType !== 3 && this.dirty) {
      if (kind === "layout") {
        let scope = "self";
        const overlay = this._animatedStyle;
        if (overlay && typeof overlay === "object") {
          for (const key of Object.keys(overlay)) {
            if (recordStyleScopeForProperty(key) === "subtree") {
              scope = "subtree";
              break;
            }
          }
        }
        pushTreeMutation("style", this, { scope, property: overlay ? "animation" : "layout" });
      } else if (kind === "style") {
        pushTreeMutation("style", this, { scope: STYLE_CHANGE_INVALIDATES_ANCESTORS ? "parent" : "subtree", property: "style" });
      }
    }
    MUTATION_EPOCH += 1;
    this._paintTextSource = false;
    this.dirty[kind] = true;
    this.dirty.paint = true;
    if (kind === "layout") {
      this.dirty.layout = true;
      LAYOUT_VERSION += 1;
    }
    if (String(this.tagName || "").toLowerCase() === "html") {
      const body = (this._children || []).find((child) => child.nodeType === 1 && !child._pseudo);
      if (body) body.markDirty(kind === "layout" ? "layout" : "paint");
    }
    if (kind === "style") {
      this._styleSource = true;
      if (detail && detail.classChange && detail.classChange.length) this.invalidateComputedForClassChange(detail.classChange);
      else this.invalidateComputed();
    }
    this._paintSource = true;
    PAINT_SOURCES.add(this);
  }
  markDirtyAggregate(kind = "paint") {
    this.dirty[kind] = true;
    this.dirty.paint = true;
    if (kind === "layout") {
      this.dirty.layout = true;
      LAYOUT_VERSION += 1;
    }
    if (kind === "style" && STYLE_CHANGE_INVALIDATES_ANCESTORS) {
      this.invalidateComputed();
      if (this._styleAffectedSource !== true) {
        this._styleAffectedSource = true;
        PAINT_SOURCES.add(this);
      }
    }
    if (this.parentElement) this.parentElement.markDirtyAggregate(kind);
  }
  clearDirty() {
    this.dirty.layout = false;
    this.dirty.paint = false;
    this._styleSource = false;
    this._paintTextSource = false;
  }
  toJSON() {
    return {
      type: this.tagName,
      id: this.id,
      class: this.classList.value,
      role: this.role,
      text: this._text,
      style: this.style.toJSON(),
      layout: { ...this.layout },
      children: this._children.map((child) => child.toJSON())
    };
  }
};

// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/dom/canvas.js
var CANVAS_DEFAULT_WIDTH = 300;
var CANVAS_DEFAULT_HEIGHT = 150;
var WRAPPED_CONTEXTS = /* @__PURE__ */ new WeakMap();
var dataUrlCanvases = /* @__PURE__ */ new Map();
function installPatchedMethod(gl, name, patched) {
  try {
    Object.defineProperty(gl, name, { value: patched, writable: true, configurable: true });
  } catch {
  }
  if (gl[name] === patched) return true;
  try {
    gl[name] = patched;
  } catch {
  }
  return gl[name] === patched;
}
function unwrapSource(value) {
  if (value && typeof value === "object") {
    const ref = value.attrs && value.attrs.canvasRef;
    if (ref) return ref;
    if (value._source) return value._source;
  }
  return value;
}
var SOURCE_FIRST = /* @__PURE__ */ new Set(["drawImage", "createPattern"]);
var PATH_ARG_METHODS = /* @__PURE__ */ new Set(["fill", "stroke", "clip"]);
var SOURCE_LAST = /* @__PURE__ */ new Set([
  "texImage2D",
  "texSubImage2D",
  "texStorage2D",
  "texStorage3D",
  "compressedTexImage2D",
  "compressedTexSubImage2D"
]);
function WebGL2RenderingContextShim() {
}
Object.defineProperty(WebGL2RenderingContextShim, "name", { value: "WebGL2RenderingContext" });
function patchGlContext(gl, track = true) {
  if (!gl || WRAPPED_CONTEXTS.has(gl)) return gl;
  try {
    const version = typeof gl.getParameter === "function" && typeof gl.VERSION === "number" ? String(gl.getParameter(gl.VERSION) || "") : "";
    const webgl2ByMethods = typeof gl.createVertexArray === "function" && typeof gl.drawBuffers === "function" && typeof gl.createTransformFeedback === "function";
    if (version.startsWith("WebGL 2") || webgl2ByMethods) {
      if (typeof globalThis.WebGL2RenderingContext === "undefined") {
        try {
          globalThis.WebGL2RenderingContext = gl.constructor && gl.constructor.name === "WebGL2RenderingContext" ? gl.constructor : function WebGL2RenderingContext() {
          };
        } catch {
        }
      }
      if (!gl.constructor || gl.constructor.name !== "WebGL2RenderingContext") {
        try {
          Object.defineProperty(gl, "constructor", {
            configurable: true,
            value: WebGL2RenderingContextShim
          });
        } catch {
        }
      }
    }
  } catch {
  }
  for (const name of SOURCE_LAST) {
    const original = gl[name];
    if (typeof original !== "function") continue;
    const patched = function patchedUpload(...args) {
      if (args.length) args[args.length - 1] = unwrapSource(args[args.length - 1]);
      return original.apply(gl, args);
    };
    installPatchedMethod(gl, name, patched);
  }
  WRAPPED_CONTEXTS.set(gl, gl);
  if (track) trackCompatGl(gl);
  return gl;
}
var COMPAT_GL_PAIRS = [
  ["createTexture", "deleteTexture", "texture"],
  ["createBuffer", "deleteBuffer", "buffer"],
  ["createProgram", "deleteProgram", "program"],
  ["createShader", "deleteShader", "shader"],
  ["createFramebuffer", "deleteFramebuffer", "framebuffer"],
  ["createRenderbuffer", "deleteRenderbuffer", "renderbuffer"],
  ["createVertexArray", "deleteVertexArray", "vertexArray"],
  ["createQuery", "deleteQuery", "query"]
];
var compatGlTrackers = /* @__PURE__ */ new Map();
function trackCompatGl(gl) {
  if (!gl || compatGlTrackers.has(gl)) return;
  const sets = {};
  const originals = {};
  let wrappedAny = false;
  for (const [createName, deleteName, key] of COMPAT_GL_PAIRS) {
    if (typeof gl[createName] !== "function") continue;
    const rawCreate = gl[createName];
    const rawDelete = typeof gl[deleteName] === "function" ? gl[deleteName] : null;
    sets[key] = /* @__PURE__ */ new Set();
    originals[createName] = rawCreate;
    if (rawDelete) originals[deleteName] = rawDelete;
    const trackedCreate = function(...args) {
      const obj = rawCreate.apply(gl, args);
      if (obj) sets[key].add(obj);
      return obj;
    };
    if (!installPatchedMethod(gl, createName, trackedCreate)) continue;
    wrappedAny = true;
    if (rawDelete) {
      const trackedDelete = function(...args) {
        if (args[0]) sets[key].delete(args[0]);
        return rawDelete.apply(gl, args);
      };
      installPatchedMethod(gl, deleteName, trackedDelete);
    }
  }
  if (wrappedAny) compatGlTrackers.set(gl, { sets, originals });
}
var NON_PAINTING_CONTEXT_METHODS = /* @__PURE__ */ new Set([
  "measureText",
  "getImageData",
  "getLineDash",
  "getTransform",
  "isPointInPath",
  "isPointInStroke",
  "createLinearGradient",
  "createRadialGradient",
  "createConicGradient",
  "createPattern",
  "save",
  "restore",
  "translate",
  "rotate",
  "scale",
  "transform",
  "setTransform",
  "resetTransform",
  "beginPath",
  "moveTo",
  "lineTo",
  "bezierCurveTo",
  "quadraticCurveTo",
  "arc",
  "arcTo",
  "ellipse",
  "rect",
  "roundRect",
  "closePath",
  "clip",
  "setLineDash"
]);
var CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) {
      value = value & 1 ? 3988292384 ^ value >>> 1 : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();
function crc32Parts(parts) {
  let crc = 4294967295;
  for (const bytes of parts) {
    for (let index = 0; index < bytes.length; index++) {
      crc = CRC_TABLE[(crc ^ bytes[index]) & 255] ^ crc >>> 8;
    }
  }
  return (crc ^ 4294967295) >>> 0;
}
function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let index = 0; index < bytes.length; index++) {
    a += bytes[index];
    if (a >= 65521) a -= 65521;
    b += a;
    if (b >= 65521) b -= 65521;
  }
  return (b << 16 | a) >>> 0;
}
function be32(value) {
  return [value >>> 24 & 255, value >>> 16 & 255, value >>> 8 & 255, value & 255];
}
var PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
function fastPngDataUrl(width, height, rgba) {
  const stride = width * 4;
  const rawLength = height * (stride + 1);
  const raw = new Uint8Array(rawLength);
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1);
    raw[row] = 0;
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), row + 1);
  }
  const blocks = Math.max(1, Math.ceil(rawLength / 65535));
  const zlibLength = 2 + blocks * 5 + rawLength + 4;
  const zlib = new Uint8Array(zlibLength);
  let cursor = 0;
  zlib[cursor++] = 120;
  zlib[cursor++] = 1;
  for (let block = 0; block < blocks; block++) {
    const offset = block * 65535;
    const length = Math.min(65535, rawLength - offset);
    zlib[cursor++] = block === blocks - 1 ? 1 : 0;
    zlib[cursor++] = length & 255;
    zlib[cursor++] = length >>> 8 & 255;
    zlib[cursor++] = ~length & 255;
    zlib[cursor++] = ~length >>> 8 & 255;
    zlib.set(raw.subarray(offset, offset + length), cursor);
    cursor += length;
  }
  const adler = adler32(raw);
  zlib[cursor++] = adler >>> 24 & 255;
  zlib[cursor++] = adler >>> 16 & 255;
  zlib[cursor++] = adler >>> 8 & 255;
  zlib[cursor++] = adler & 255;
  const ihdr = new Uint8Array(13);
  ihdr.set(be32(width), 0);
  ihdr.set(be32(height), 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const total = PNG_SIGNATURE.length + (12 + ihdr.length) + (12 + zlib.length) + 12;
  const png = new Uint8Array(total);
  png.set(PNG_SIGNATURE, 0);
  let at = PNG_SIGNATURE.length;
  const writeChunk = (type, data) => {
    const typeBytes = [type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)];
    png.set(be32(data.length), at);
    png.set(typeBytes, at + 4);
    png.set(data, at + 8);
    png.set(be32(crc32Parts([typeBytes, data])), at + 8 + data.length);
    at += 12 + data.length;
  };
  writeChunk("IHDR", ihdr);
  writeChunk("IDAT", zlib);
  writeChunk("IEND", new Uint8Array(0));
  let binary = "";
  for (let index = 0; index < png.length; index += 32768) {
    binary += String.fromCharCode.apply(null, png.subarray(index, index + 32768));
  }
  return "data:image/png;base64," + btoa(binary);
}
function wrapContext(context, onMutate) {
  const existing = WRAPPED_CONTEXTS.get(context);
  if (existing) return existing;
  const bound = /* @__PURE__ */ new Map();
  const wrapped = new Proxy(context, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== "function") return value;
      if (!bound.has(prop)) {
        const paint = typeof onMutate === "function" && !NON_PAINTING_CONTEXT_METHODS.has(prop);
        if (SOURCE_FIRST.has(prop)) {
          bound.set(prop, (...args) => {
            if (paint) onMutate();
            return target[prop](unwrapSource(args[0]), ...args.slice(1));
          });
        } else if (SOURCE_LAST.has(prop)) {
          bound.set(prop, (...args) => {
            if (paint) onMutate();
            if (args.length) args[args.length - 1] = unwrapSource(args[args.length - 1]);
            return target[prop](...args);
          });
        } else {
          bound.set(prop, (...args) => {
            if (paint) onMutate();
            if (PATH_ARG_METHODS.has(prop) && args[0] && args[0].__isPath2DShim) {
              target.beginPath();
              args[0]._replay(target);
              return target[prop](...args.slice(1));
            }
            return target[prop](...args);
          });
        }
      }
      return bound.get(prop);
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    }
  });
  WRAPPED_CONTEXTS.set(context, wrapped);
  return wrapped;
}
function toPixels(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}
function createCanvasNode(platform, attrs = {}) {
  const node = new UINode("canvas");
  const initial = attrs || {};
  for (const [key, value] of Object.entries(initial)) {
    if (key === "id") node.id = String(value);
    else if (key === "class" || key === "className") node.className = value;
    else if (key === "style") continue;
    else node.attrs[key] = value;
  }
  const state = {
    width: toPixels(initial.width, CANVAS_DEFAULT_WIDTH),
    height: toPixels(initial.height, CANVAS_DEFAULT_HEIGHT)
  };
  let canvasRef = null;
  let context = null;
  let attempted = false;
  let drawVersion = 0;
  let dataUrlCache = null;
  const invalidateDataUrl = () => {
    dataUrlCache = null;
    drawVersion += 1;
  };
  const applySize = () => {
    if (!canvasRef) return;
    invalidateDataUrl();
    const width = Math.max(1, Math.round(state.width));
    const height = Math.max(1, Math.round(state.height));
    try {
      canvasRef.width = width;
      canvasRef.height = height;
    } catch {
    }
  };
  const ensureCanvas = () => {
    if (attempted) return canvasRef;
    attempted = true;
    if (!platform || typeof platform.createCanvas !== "function") return null;
    try {
      canvasRef = platform.createCanvas(Math.max(1, Math.round(state.width)), Math.max(1, Math.round(state.height)));
    } catch {
      canvasRef = null;
    }
    if (canvasRef) {
      applySize();
      node.attrs.canvasRef = canvasRef;
    }
    return canvasRef;
  };
  const syncIntrinsicSize = () => {
    node.intrinsicSize = { width: state.width, height: state.height };
    node.attrs.width = state.width;
    node.attrs.height = state.height;
    node.markDirty("layout");
  };
  Object.defineProperty(node, "width", {
    configurable: true,
    enumerable: true,
    get() {
      return state.width;
    },
    set(value) {
      state.width = Math.max(0, Number(value) || 0);
      applySize();
      syncIntrinsicSize();
    }
  });
  Object.defineProperty(node, "height", {
    configurable: true,
    enumerable: true,
    get() {
      return state.height;
    },
    set(value) {
      state.height = Math.max(0, Number(value) || 0);
      applySize();
      syncIntrinsicSize();
    }
  });
  const glContexts = /* @__PURE__ */ new Map();
  node.getContext = (type = "2d", contextOptions) => {
    if (type !== "2d" && type !== "2dcontext" && platform && platform.directScreenCanvas === true && !platform.__directClaimed && typeof platform.getScreenCanvas === "function") {
      try {
        const info = typeof platform.getSystemInfoSync === "function" ? platform.getSystemInfoSync() : null;
        const rect = typeof node.getBoundingClientRect === "function" ? node.getBoundingClientRect() : null;
        if (info && rect && rect.x <= 1 && rect.y <= 1 && rect.width >= info.windowWidth - 1 && rect.height >= info.windowHeight - 1) {
          const shared = platform.getScreenCanvas();
          if (shared) {
            platform.__directClaimed = true;
            canvasRef = shared;
            attempted = true;
            node.attrs.canvasRef = shared;
            node.attrs.directShared = true;
          }
        }
      } catch {
      }
    }
    const canvas = ensureCanvas();
    if (!canvas || typeof canvas.getContext !== "function") return null;
    if (type !== "2d" && type !== "2dcontext") {
      const key = String(type);
      if (glContexts.has(key)) return glContexts.get(key);
      let gl = null;
      try {
        gl = canvas.getContext(type, { ...contextOptions || {}, preserveDrawingBuffer: true }) ?? null;
      } catch {
        gl = null;
      }
      if (gl) gl = patchGlContext(gl, !node.attrs.directShared);
      if (gl) {
        for (const name of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced", "clear"]) {
          const original = gl[name];
          if (typeof original !== "function") continue;
          installPatchedMethod(gl, name, (...args) => {
            drawVersion += 1;
            return original.apply(gl, args);
          });
        }
      }
      glContexts.set(key, gl);
      return gl;
    }
    if (!context) {
      try {
        const small = state.width <= 256 && state.height <= 256;
        context = canvas.getContext("2d", {
          ...small ? { willReadFrequently: true } : {},
          ...contextOptions || {}
        }) ?? null;
      } catch {
        context = null;
      }
      if (context) context = wrapContext(context, invalidateDataUrl);
    }
    return context;
  };
  node.__drawVersion = () => drawVersion;
  node.toDataURL = (type = "image/png", quality) => {
    const key = String(type) + "|" + (quality == null ? "" : String(quality));
    if (dataUrlCache && dataUrlCache.key === key) return dataUrlCache.url;
    const canvas = ensureCanvas();
    if (!canvas || typeof canvas.toDataURL !== "function") return "";
    let url = "";
    if (String(type) === "image/png" && context && typeof btoa === "function" && state.width <= 256 && state.height <= 256) {
      try {
        const width = Math.max(1, Math.round(state.width));
        const height = Math.max(1, Math.round(state.height));
        const pixels = context.getImageData(0, 0, width, height);
        url = fastPngDataUrl(width, height, pixels.data);
      } catch {
        url = "";
      }
    }
    if (!url) {
      try {
        url = canvas.toDataURL(type, quality);
      } catch {
        url = "";
      }
    }
    if (url) {
      dataUrlCache = { key, url };
      if (dataUrlCanvases.size >= 64) dataUrlCanvases.clear();
      dataUrlCanvases.set(url, node);
    }
    return url;
  };
  node.toTempFilePath = (options) => platform && typeof platform.toTempFilePath === "function" ? platform.toTempFilePath(ensureCanvas(), options) : Promise.resolve("");
  node.setPointerCapture = () => {
  };
  node.releasePointerCapture = () => {
  };
  node.hasPointerCapture = () => false;
  ensureCanvas();
  syncIntrinsicSize();
  return node;
}
var canvas_default = createCanvasNode;

// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/dom/shim.js
var elementFromPointHook = null;
function setElementFromPointHook(hook) {
  elementFromPointHook = typeof hook === "function" ? hook : null;
}
var camel = (name) => {
  const text = String(name);
  if (text.startsWith("--")) return text;
  return text.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
};
var PIXEL_PROPS = /* @__PURE__ */ new Set([
  "width",
  "height",
  "minWidth",
  "maxWidth",
  "minHeight",
  "maxHeight",
  "left",
  "top",
  "right",
  "bottom",
  "gap",
  "rowGap",
  "columnGap",
  "flexBasis",
  "fontSize",
  "letterSpacing",
  "wordSpacing",
  "lineHeight",
  "borderRadius",
  "borderWidth",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "marginTop",
  "marginRight",
  "marginBottom",
  "marginLeft"
]);
var BROWSER_WINDOW_APIS = /* @__PURE__ */ new Set([
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
  "Worker",
  "SharedWorker",
  "ServiceWorker",
  "indexedDB",
  "localStorage",
  "sessionStorage",
  "caches",
  "navigator",
  "location",
  "history",
  "screen",
  "matchMedia",
  "getComputedStyle",
  "getSelection",
  "requestIdleCallback",
  "IntersectionObserver",
  "MutationObserver",
  "ResizeObserver",
  "PerformanceObserver",
  "performance",
  "crypto",
  "URL",
  "URLSearchParams",
  "Blob",
  "File",
  "FileReader",
  "FormData",
  "DOMParser",
  "XMLSerializer",
  "TextEncoder",
  "TextDecoder",
  "atob",
  "btoa",
  "structuredClone",
  "queueMicrotask",
  "alert",
  "confirm",
  "prompt",
  "open",
  "close",
  "focus",
  "blur",
  "stop",
  "scroll",
  "scrollTo",
  "scrollBy",
  "postMessage",
  "addEventListener",
  "removeEventListener",
  "dispatchEvent",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "devicePixelRatio",
  "innerWidth",
  "innerHeight",
  "outerWidth",
  "outerHeight",
  "pageXOffset",
  "pageYOffset",
  "scrollX",
  "scrollY",
  "Image",
  "Audio",
  "AudioContext",
  "OffscreenCanvas",
  "CanvasRenderingContext2D",
  "WebGLRenderingContext",
  "HTMLElement",
  "Element",
  "Node",
  "CustomEvent",
  "Event",
  "KeyboardEvent",
  "MouseEvent",
  "PointerEvent",
  "TouchEvent",
  "Notification",
  "geolocation"
]);
function strictProxy(target, label, knownApis = null) {
  return new Proxy(target, {
    get(object, property) {
      if (typeof property === "symbol") return object[property];
      if (property in object) return object[property];
      if (knownApis && !knownApis.has(String(property))) return void 0;
      throw new Error("[strict-dom] " + label + "." + String(property) + " is not mapped by the adapter");
    },
    set(object, property, value) {
      object[property] = value;
      return true;
    },
    has(object, property) {
      return property in object;
    },
    ownKeys(object) {
      return Reflect.ownKeys(object);
    },
    getOwnPropertyDescriptor(object, property) {
      return Reflect.getOwnPropertyDescriptor(object, property);
    }
  });
}
function formatLength(value) {
  if (typeof value === "number") return value + "px";
  return String(value);
}
function formatComputedValue(key, value) {
  if (value == null) return "";
  if (typeof value === "number") return PIXEL_PROPS.has(key) ? value + "px" : String(value);
  if (typeof value === "object") {
    if ("top" in value && "left" in value) {
      return [value.top, value.right, value.bottom, value.left].map(formatLength).join(" ");
    }
    if ("width" in value && "color" in value) return "1px " + value.color;
    if ("x" in value && "color" in value) return value.x + "px " + value.y + "px " + value.blur + "px " + value.color;
    if (value.stops || value.layers) return value.raw || "";
    return "";
  }
  return String(value);
}
var ShimURLSearchParams = class {
  constructor(init = "") {
    this._entries = [];
    if (init == null) return;
    if (typeof init === "string") {
      for (const pair of init.replace(/^\?/, "").split("&")) {
        if (!pair) continue;
        const index = pair.indexOf("=");
        const key = index < 0 ? pair : pair.slice(0, index);
        const value = index < 0 ? "" : pair.slice(index + 1);
        this._entries.push([decodePart(key), decodePart(value)]);
      }
      return;
    }
    if (Array.isArray(init)) {
      for (const entry of init) this._entries.push([String(entry[0]), String(entry[1] ?? "")]);
      return;
    }
    if (typeof init === "object") {
      for (const [key, value] of Object.entries(init)) this._entries.push([String(key), String(value ?? "")]);
    }
  }
  get size() {
    return this._entries.length;
  }
  get(name) {
    const key = String(name);
    const found = this._entries.find((entry) => entry[0] === key);
    return found ? found[1] : null;
  }
  getAll(name) {
    const key = String(name);
    return this._entries.filter((entry) => entry[0] === key).map((entry) => entry[1]);
  }
  has(name) {
    return this._entries.some((entry) => entry[0] === String(name));
  }
  append(name, value) {
    this._entries.push([String(name), String(value)]);
  }
  set(name, value) {
    const key = String(name);
    const target = this._entries.find((entry) => entry[0] === key);
    if (target) target[1] = String(value);
    else this._entries.push([key, String(value)]);
  }
  delete(name) {
    this._entries = this._entries.filter((entry) => entry[0] !== String(name));
  }
  sort() {
    this._entries.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  }
  forEach(callback, thisArg) {
    for (const [key, value] of this._entries) callback.call(thisArg, value, key, this);
  }
  *entries() {
    yield* this._entries;
  }
  *keys() {
    for (const [key] of this._entries) yield key;
  }
  *values() {
    for (const [, value] of this._entries) yield value;
  }
  [Symbol.iterator]() {
    return this.entries();
  }
  toString() {
    return this._entries.map(([key, value]) => encodePart(key) + "=" + encodePart(value)).join("&");
  }
};
function decodePart(value) {
  try {
    return decodeURIComponent(String(value).replace(/\+/g, " "));
  } catch {
    return String(value);
  }
}
function encodePart(value) {
  return encodeURIComponent(String(value)).replace(/%20/g, "+");
}
function audioParam(value = 0) {
  return {
    value,
    defaultValue: value,
    minValue: -34e37,
    maxValue: 34e37,
    setValueAtTime() {
      return this;
    },
    linearRampToValueAtTime() {
      return this;
    },
    exponentialRampToValueAtTime() {
      return this;
    },
    setTargetAtTime() {
      return this;
    },
    setValueCurveAtTime() {
      return this;
    },
    cancelScheduledValues() {
      return this;
    },
    cancelAndHoldAtTime() {
      return this;
    }
  };
}
function audioNode(extra = {}) {
  return {
    connect(target) {
      return target;
    },
    disconnect() {
    },
    ...extra
  };
}
var ShimAudioContext = class {
  constructor() {
    this.state = "running";
    this.sampleRate = 44100;
    this.currentTime = 0;
    this.baseLatency = 0;
    this.destination = audioNode({ maxChannelCount: 2 });
    this.listener = audioNode({ positionX: audioParam(0), positionY: audioParam(0), positionZ: audioParam(0) });
    this.onstatechange = null;
  }
  createGain() {
    return audioNode({ gain: audioParam(1) });
  }
  createDynamicsCompressor() {
    return audioNode({
      threshold: audioParam(-24),
      knee: audioParam(30),
      ratio: audioParam(12),
      attack: audioParam(3e-3),
      release: audioParam(0.25),
      reduction: 0
    });
  }
  createBufferSource() {
    return audioNode({
      buffer: null,
      loop: false,
      loopStart: 0,
      loopEnd: 0,
      playbackRate: audioParam(1),
      detune: audioParam(0),
      onended: null,
      start() {
      },
      stop() {
      },
      addEventListener() {
      },
      removeEventListener() {
      }
    });
  }
  createOscillator() {
    return audioNode({
      type: "sine",
      frequency: audioParam(440),
      detune: audioParam(0),
      onended: null,
      start() {
      },
      stop() {
      },
      setPeriodicWave() {
      },
      addEventListener() {
      },
      removeEventListener() {
      }
    });
  }
  createBiquadFilter() {
    return audioNode({
      type: "lowpass",
      frequency: audioParam(350),
      Q: audioParam(1),
      gain: audioParam(0),
      detune: audioParam(0)
    });
  }
  createStereoPanner() {
    return audioNode({ pan: audioParam(0) });
  }
  createPanner() {
    return audioNode({ positionX: audioParam(0), positionY: audioParam(0), positionZ: audioParam(0) });
  }
  createConvolver() {
    return audioNode({ buffer: null, normalize: true });
  }
  createWaveShaper() {
    return audioNode({ curve: null, oversample: "none" });
  }
  createDelay() {
    return audioNode({ delayTime: audioParam(0) });
  }
  createAnalyser() {
    return audioNode({
      fftSize: 2048,
      frequencyBinCount: 1024,
      smoothingTimeConstant: 0.8,
      getByteFrequencyData() {
      },
      getByteTimeDomainData() {
      },
      getFloatFrequencyData() {
      }
    });
  }
  createChannelMerger() {
    return audioNode({ numberOfInputs: 6 });
  }
  createChannelSplitter() {
    return audioNode({ numberOfOutputs: 6 });
  }
  createBuffer(channels = 1, length = 1, sampleRate = 44100) {
    const data = [];
    for (let index = 0; index < Math.max(1, channels); index++) data.push(new Float32Array(Math.max(1, length)));
    return {
      numberOfChannels: Math.max(1, channels),
      length: Math.max(1, length),
      sampleRate,
      duration: Math.max(1, length) / (sampleRate || 44100),
      getChannelData: (index) => data[index] || data[0]
    };
  }
  decodeAudioData(_data, onSuccess) {
    const buffer = this.createBuffer(1, 1, this.sampleRate);
    if (typeof onSuccess === "function") onSuccess(buffer);
    return Promise.resolve(buffer);
  }
  resume() {
    this.state = "running";
    return Promise.resolve();
  }
  suspend() {
    this.state = "suspended";
    return Promise.resolve();
  }
  close() {
    this.state = "closed";
    return Promise.resolve();
  }
  addEventListener() {
  }
  removeEventListener() {
  }
};
function defineGlobal(key, value, force = false) {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    if (descriptor && !descriptor.configurable) return false;
    if (!force && globalThis[key] != null) return false;
    Object.defineProperty(globalThis, key, {
      configurable: true,
      enumerable: descriptor ? descriptor.enumerable : true,
      writable: true,
      value
    });
    return true;
  } catch {
    return false;
  }
}
var ShimResizeObserver = class {
  constructor(callback) {
    this.callback = typeof callback === "function" ? callback : () => {
    };
    this.targets = /* @__PURE__ */ new Set();
  }
  observe(target) {
    if (!target) return;
    this.targets.add(target);
    Promise.resolve().then(() => this.report([target]));
  }
  report(targets) {
    const entries = [];
    for (const target of this.targets) {
      if (!targets.includes(target)) continue;
      const rect = typeof target.getBoundingClientRect === "function" ? target.getBoundingClientRect() : { width: 0, height: 0, top: 0, left: 0 };
      entries.push({
        target,
        contentRect: { ...rect, width: rect.width, height: rect.height },
        borderBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }],
        contentBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }]
      });
    }
    if (entries.length) this.callback(entries, this);
  }
  unobserve(target) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
  }
};
var ShimIntersectionObserver = class {
  constructor(callback) {
    this.callback = typeof callback === "function" ? callback : () => {
    };
  }
  observe() {
  }
  unobserve() {
  }
  disconnect() {
  }
  takeRecords() {
    return [];
  }
};
function installDomShim(platform, root, options = {}) {
  if (platform && typeof platform.loadImage === "function") {
    setUiImgLoadBridge((url) => platform.loadImage(url));
    if (root) hydrateImgLoadsUnder(root);
  }
  const strict = options.strict ?? platform.strict ?? true;
  const info = platform.getSystemInfoSync();
  const live = {
    width: options.viewport?.width ?? info.windowWidth ?? info.screenWidth ?? 375,
    height: options.viewport?.height ?? info.windowHeight ?? info.screenHeight ?? 667,
    pixelRatio: info.pixelRatio || 1
  };
  const rules = options.rules || root.styleRules || [];
  const variables = options.variables || {};
  const pseudoRules = options.pseudoRules || [];
  const mediaEnv = {
    reducedMotion: options.reducedMotion === true,
    colorScheme: options.colorScheme || "light",
    pointerCoarse: info.pointerCoarse === true,
    devicePixelRatio: live.pixelRatio
  };
  setMediaEnvironment({ width: live.width, height: live.height }, mediaEnv);
  const windowListeners = /* @__PURE__ */ new Map();
  const documentListeners = /* @__PURE__ */ new Map();
  let activeElement = root;
  class ShimEvent {
    constructor(type, init = {}) {
      this.type = String(type == null ? "" : type);
      this.detail = init.detail;
      this.bubbles = !!init.bubbles;
      this.cancelable = !!init.cancelable;
      this.composed = !!init.composed;
      this.defaultPrevented = false;
      this.propagationStopped = false;
      this.immediatePropagationStopped = false;
      this.cancelBubble = false;
      this.target = null;
      this.currentTarget = null;
      this.timeStamp = Date.now();
    }
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
      this.returnValue = false;
    }
    stopPropagation() {
      this.propagationStopped = true;
      this.cancelBubble = true;
    }
    stopImmediatePropagation() {
      this.immediatePropagationStopped = true;
      this.stopPropagation();
    }
    composedPath() {
      return this.target ? [this.target] : [];
    }
    get isTrusted() {
      return false;
    }
  }
  class ShimMouseEvent extends ShimEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.clientX = Number(init.clientX) || 0;
      this.clientY = Number(init.clientY) || 0;
      this.screenX = Number(init.screenX) || 0;
      this.screenY = Number(init.screenY) || 0;
      this.movementX = Number(init.movementX) || 0;
      this.movementY = Number(init.movementY) || 0;
      this.offsetX = this.clientX;
      this.offsetY = this.clientY;
      this.button = Number(init.button) || 0;
      this.buttons = Number(init.buttons) || 0;
      this.ctrlKey = !!init.ctrlKey;
      this.shiftKey = !!init.shiftKey;
      this.altKey = !!init.altKey;
      this.metaKey = !!init.metaKey;
    }
  }
  class ShimPointerEvent extends ShimMouseEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.pointerId = Number(init.pointerId) || 1;
      this.pointerType = init.pointerType || "touch";
      this.width = Number(init.width) || 1;
      this.height = Number(init.height) || 1;
      this.pressure = Number(init.pressure) || 0;
      this.isPrimary = init.isPrimary !== false;
    }
  }
  class ShimKeyboardEvent extends ShimEvent {
    constructor(type, init = {}) {
      super(type, init);
      const keyCode = Number(init.keyCode ?? init.which ?? 0);
      const which = Number(init.which ?? init.keyCode ?? 0);
      this.key = init.key || "";
      this.code = init.code || "";
      this.location = Number(init.location) || 0;
      this.keyCode = Number.isFinite(keyCode) ? keyCode : 0;
      this.which = Number.isFinite(which) ? which : 0;
      this.charCode = Number(init.charCode) || 0;
      this.repeat = !!init.repeat;
      this.isComposing = !!init.isComposing;
      this.ctrlKey = !!init.ctrlKey;
      this.shiftKey = !!init.shiftKey;
      this.altKey = !!init.altKey;
      this.metaKey = !!init.metaKey;
    }
    getModifierState(name) {
      const key = { Alt: "altKey", Control: "ctrlKey", Meta: "metaKey", Shift: "shiftKey" }[String(name || "")];
      return key ? !!this[key] : false;
    }
  }
  class ShimTouchEvent extends ShimEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.touches = init.touches || [];
      this.targetTouches = init.targetTouches || [];
      this.changedTouches = init.changedTouches || [];
    }
  }
  class ShimFocusEvent extends ShimEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.relatedTarget = init.relatedTarget || null;
    }
  }
  class ShimMessageEvent extends ShimEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.data = init.data;
      this.origin = init.origin || "";
    }
  }
  class CustomEvent extends ShimEvent {
  }
  class Event extends ShimEvent {
  }
  class MouseEvent extends ShimMouseEvent {
  }
  class PointerEvent extends ShimPointerEvent {
  }
  class KeyboardEvent extends ShimKeyboardEvent {
  }
  class TouchEvent extends ShimTouchEvent {
  }
  class FocusEvent extends ShimFocusEvent {
  }
  class MessageEvent extends ShimMessageEvent {
  }
  const addListener = (store) => (type, handler, options2) => {
    if (!handler) return;
    const signal = options2 && typeof options2 === "object" ? options2.signal : null;
    if (signal && signal.aborted) return;
    if (!store.has(type)) store.set(type, /* @__PURE__ */ new Set());
    store.get(type).add(handler);
    if (signal && typeof signal.addEventListener === "function") {
      try {
        signal.addEventListener("abort", () => {
          store.get(type)?.delete(handler);
        }, { once: true });
      } catch {
      }
    }
  };
  const removeListener = (store) => (type, handler) => {
    store.get(type)?.delete(handler);
  };
  const immediateStopEnabled = () => globalThis.__typoraDisableStopImmediatePropagation !== true;
  const isImmediateStopped = (event) => !!event && (event.immediatePropagationStopped === true || event.propagationStopped === true && event.cancelBubble !== true);
  const shouldBreakImmediate = (event) => immediateStopEnabled() && isImmediateStopped(event);
  const dispatchTo = (store, event) => {
    for (const handler of [...store.get(event.type) || []]) {
      if (shouldBreakImmediate(event)) break;
      if (typeof handler === "function") handler(event);
      else if (handler && typeof handler.handleEvent === "function") handler.handleEvent(event);
      if (shouldBreakImmediate(event)) break;
    }
    return !event.defaultPrevented;
  };
  let domContentLoadedFired = false;
  const dispatch = (store) => (event) => {
    if (event && event.type === "DOMContentLoaded") domContentLoadedFired = true;
    dispatchTo(store, event);
    return !event.defaultPrevented;
  };
  const getComputedStyle = (element, pseudoElement = null) => {
    const target = element && element.style ? element : root;
    let computed;
    if (pseudoElement) {
      const base = String(pseudoElement).startsWith("::") ? pseudoElement : "::" + pseudoElement;
      if (base === "::first-line") {
        const first = firstLineStyleOf(target);
        computed = first || resolveComputedStyle(target, rules, variables);
      } else {
        computed = { ...INITIAL_STYLE };
        for (const rule of pseudoRules) {
          if (rule.pseudo !== base) continue;
          if (rule.media && !ruleMediaMatches(rule)) continue;
          if (!target.matches?.(rule.selector)) continue;
          Object.assign(computed, rule.style);
        }
      }
    } else {
      computed = resolveComputedStyle(target, rules, variables);
    }
    const important = computed.important || /* @__PURE__ */ new Set();
    const usedFontPx = () => {
      if (pseudoElement || globalThis.__typoraDisableComputedFontPx === true) return null;
      try {
        const px = resolvedFontPxOf(target);
        return Number.isFinite(px) && px > 0 ? px : null;
      } catch {
        return null;
      }
    };
    const api = {
      getPropertyValue(name) {
        const key = camel(name);
        if (key === "fontSize") {
          const px = usedFontPx();
          if (px != null) return px + "px";
        }
        if (key === "lineHeight") {
          const px = usedFontPx();
          return lineHeightOf(px != null ? { ...computed, fontSize: px } : computed) + "px";
        }
        if (key in computed) return formatComputedValue(key, computed[key]);
        if (key === "display") return defaultDisplay(target.tagName);
        const initial = INITIAL_STYLE[key];
        return initial == null ? "" : formatComputedValue(key, initial);
      },
      getPropertyPriority(name) {
        return important.has(camel(name)) ? "important" : "";
      },
      item(index) {
        return Object.values(computed)[index] ?? "";
      },
      get length() {
        return Object.keys(computed).length;
      },
      get cssText() {
        return Object.entries(computed).map(([key, value]) => key + ": " + formatComputedValue(key, value)).join("; ");
      },
      get [Symbol.toStringTag]() {
        return "CSSStyleDeclaration";
      }
    };
    return new Proxy(api, {
      get(object, property) {
        if (typeof property === "symbol" || property in object) return object[property];
        return api.getPropertyValue(String(property));
      },
      has(object, property) {
        return property in object || camel(String(property)) in computed;
      }
    });
  };
  const createMediaQueryList = (query) => {
    const listeners = /* @__PURE__ */ new Set();
    const evaluate = () => mediaMatches(query, {
      viewport: { width: live.width, height: live.height },
      reducedMotion: mediaEnv.reducedMotion,
      colorScheme: mediaEnv.colorScheme,
      pointerCoarse: mediaEnv.pointerCoarse,
      devicePixelRatio: live.pixelRatio
    });
    const list = {
      media: String(query),
      onchange: null,
      get matches() {
        return evaluate();
      },
      addListener(handler) {
        if (handler) listeners.add(handler);
      },
      removeListener(handler) {
        listeners.delete(handler);
      },
      addEventListener(type, handler) {
        if (type === "change" && handler) listeners.add(handler);
      },
      removeEventListener(type, handler) {
        if (type === "change") listeners.delete(handler);
      },
      dispatchEvent(event) {
        for (const handler of listeners) handler(event);
        return true;
      }
    };
    return list;
  };
  class ShimImage {
    constructor(width = 0, height = 0) {
      this.naturalWidth = width;
      this.naturalHeight = height;
      this.width = width;
      this.height = height;
      this.complete = false;
      this.crossOrigin = null;
      this.alt = "";
      this.onload = null;
      this.onerror = null;
      this._src = "";
      this._loadedSrc = "";
      this._loadSeq = 0;
      this._listeners = /* @__PURE__ */ new Map();
    }
    get src() {
      return this._src;
    }
    set src(value) {
      this._src = String(value ?? "");
      this.complete = false;
      this.naturalWidth = 0;
      this.naturalHeight = 0;
      this._loadedSrc = "";
      this._load();
    }
    get currentSrc() {
      return this._loadedSrc || "";
    }
    addEventListener(type, handler) {
      if (!this._listeners.has(type)) this._listeners.set(type, /* @__PURE__ */ new Set());
      this._listeners.get(type).add(handler);
    }
    removeEventListener(type, handler) {
      this._listeners.get(type)?.delete(handler);
    }
    dispatchEvent(event) {
      for (const handler of this._listeners.get(event.type) || []) handler(event);
      return true;
    }
    _load() {
      const seq = ++this._loadSeq;
      const url = this._src;
      if (!url || typeof platform.loadImage !== "function") return;
      const fail = () => {
        if (seq !== this._loadSeq || url !== this._src) return;
        this.complete = true;
        this.naturalWidth = 0;
        this.naturalHeight = 0;
        this.onerror?.({ type: "error", target: this });
        this.dispatchEvent({ type: "error", target: this });
      };
      try {
        Promise.resolve(platform.loadImage(url)).then((result) => {
          if (seq !== this._loadSeq || url !== this._src) return;
          if (!result) {
            fail();
            return;
          }
          this.naturalWidth = result.width ?? result.naturalWidth ?? 0;
          this.naturalHeight = result.height ?? result.naturalHeight ?? 0;
          this.width = this.naturalWidth;
          this.height = this.naturalHeight;
          this._source = result.image || null;
          this._loadedSrc = url;
          this.complete = true;
          this.onload?.({ type: "load", target: this });
          this.dispatchEvent({ type: "load", target: this });
        }).catch(fail);
      } catch {
      }
    }
  }
  class ShimAudio {
    constructor(src = "") {
      this.src = String(src ?? "");
      this.volume = 1;
      this.muted = false;
      this.loop = false;
      this.currentTime = 0;
      this.duration = 0;
      this.paused = true;
      this.preload = "auto";
      this._listeners = /* @__PURE__ */ new Map();
      this._handle = null;
    }
    _ensureHandle() {
      if (this._handle || typeof platform.createAudio !== "function") return this._handle;
      try {
        this._handle = platform.createAudio(this.src);
      } catch {
        this._handle = null;
      }
      return this._handle;
    }
    play() {
      this.paused = false;
      try {
        this._ensureHandle()?.play?.();
      } catch {
      }
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
      try {
        this._handle?.stop?.();
      } catch {
      }
    }
    stop() {
      this.paused = true;
      this.currentTime = 0;
      try {
        this._handle?.stop?.();
      } catch {
      }
    }
    load() {
      return void 0;
    }
    cloneNode() {
      return new ShimAudio(this.src);
    }
    canPlayType() {
      return "";
    }
    setAttribute(name, value) {
      this[name] = value;
    }
    getAttribute(name) {
      return this[name] ?? null;
    }
    addEventListener(type, handler) {
      if (!this._listeners.has(type)) this._listeners.set(type, /* @__PURE__ */ new Set());
      this._listeners.get(type).add(handler);
    }
    removeEventListener(type, handler) {
      this._listeners.get(type)?.delete(handler);
    }
    dispatchEvent(event) {
      for (const handler of this._listeners.get(event.type) || []) handler(event);
      return true;
    }
  }
  const storageFrom = (getter, setter, remover) => {
    const memory = /* @__PURE__ */ new Map();
    const read = typeof getter === "function" ? getter : (key) => memory.get(key);
    const write = typeof setter === "function" ? setter : (key, value) => memory.set(key, value);
    const drop = typeof remover === "function" ? remover : (key) => memory.delete(key);
    return {
      getItem: (key) => {
        const value = read(String(key));
        return value == null ? null : String(value);
      },
      setItem: (key, value) => write(String(key), String(value)),
      removeItem: (key) => drop(String(key)),
      clear() {
        for (const key of [...memory.keys()]) drop(key);
        memory.clear();
      },
      key: (index) => {
        const keys = [...memory.keys()];
        return keys[Number(index)] ?? null;
      },
      get length() {
        return memory.size;
      }
    };
  };
  const elementFromPointImpl = (x, y) => {
    if (!elementFromPointHook) return null;
    const px = Number(x);
    const py = Number(y);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
    if (px < 0 || py < 0 || px >= live.width || py >= live.height) return null;
    return elementFromPointHook(root, px, py);
  };
  const documentQuerySelector = (selector) => {
    if (globalThis.__typoraDisableDocumentRootSelfQuery === true) return root.querySelector(selector);
    const docEl = documentObject.documentElement;
    if (docEl && docEl.matches(selector)) return docEl;
    return docEl ? docEl.querySelector(selector) : root.querySelector(selector);
  };
  const documentQuerySelectorAll = (selector) => {
    if (globalThis.__typoraDisableDocumentRootSelfQuery === true) return root.querySelectorAll(selector);
    const docEl = documentObject.documentElement;
    if (!docEl) return root.querySelectorAll(selector);
    const found = [];
    if (docEl.matches(selector)) found.push(docEl);
    const rest = docEl.querySelectorAll(selector);
    for (let i = 0; i < rest.length; i += 1) found.push(rest[i]);
    return found;
  };
  const documentObject = {
    body: root,
    documentElement: new UINode("html"),
    head: new UINode("head"),
    hidden: !!info.background,
    readyState: "complete",
    visibilityState: info.background ? "hidden" : "visible",
    title: "",
    createElement(tag) {
      const name = String(tag || "div").toLowerCase();
      if (name === "canvas") return createCanvasNode(platform, {});
      if (name === "image") return new ShimImage();
      return new UINode(name);
    },
    // three 用 createElementNS 建 canvas（xhtml 命名空间）：忽略命名空间走 createElement。
    // 本对象被 strictProxy 包裹，未声明的属性访问直接抛错（真机实测 createElementNS），
    // 必须在文档对象上自有实现，不能转发宿主。
    createElementNS(_namespace, tagName) {
      return this.createElement(tagName);
    },
    // 全屏在小游戏/嵌入环境无对应物：恒报未全屏，toggle 走到 requestFullscreen
    // 缺失分支自然跳过。缺此声明时严格代理读 document.fullscreenElement 直接抛错
    // （盒子头设置页 is() 实测整页崩）。exitFullscreen 给个 resolved Promise 兜底。
    fullscreenElement: null,
    fullscreenEnabled: false,
    exitFullscreen() {
      return Promise.resolve();
    },
    // 宿主未映射 createRange（真机严格适配层抛错）：返回空矩形 Range，量宽探针
    // 据此走 canvas 回退（measure.js/glyphs.js 已有回退路径）。
    createRange() {
      return {
        startOffset: 0,
        endOffset: 0,
        setStart() {
        },
        setEnd() {
        },
        setStartAfter() {
        },
        setEndAfter() {
        },
        collapse() {
        },
        selectNode() {
        },
        selectNodeContents() {
        },
        getClientRects() {
          return [];
        },
        getBoundingClientRect() {
          return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };
        }
      };
    },
    createTextNode(text) {
      const node = new UINode("#text");
      node.textContent = text;
      return node;
    },
    getElementById(id) {
      return documentQuerySelector("#" + String(id));
    },
    getElementsByClassName(name) {
      return documentQuerySelectorAll("." + String(name).trim().split(/\s+/).join("."));
    },
    getElementsByTagName(tag) {
      return documentQuerySelectorAll(String(tag));
    },
    contains(node) {
      if (node == null) return false;
      if (node === documentObject || node === documentValue) return true;
      if (node === documentObject.head) return true;
      return documentObject.documentElement.contains(node);
    },
    get elementFromPoint() {
      if (globalThis.__typoraDisableElementFromPointMap === true) {
        if (strict) throw new Error("[strict-dom] document.elementFromPoint is not mapped by the adapter");
        return void 0;
      }
      return elementFromPointImpl;
    },
    querySelector(selector) {
      return documentQuerySelector(selector);
    },
    querySelectorAll(selector) {
      return documentQuerySelectorAll(selector);
    },
    hasFocus() {
      return typeof platform.hasFocus === "function" ? !!platform.hasFocus() : true;
    },
    get activeElement() {
      return activeElement;
    },
    set activeElement(node) {
      activeElement = node;
    },
    fonts: {
      status: "loaded",
      ready: Promise.resolve([]),
      check: () => true,
      load: () => Promise.resolve([]),
      add() {
      },
      delete() {
      },
      clear() {
      },
      forEach() {
      },
      addEventListener() {
      },
      removeEventListener() {
      }
    },
    addEventListener: addListener(documentListeners),
    removeEventListener: removeListener(documentListeners),
    dispatchEvent: dispatch(documentListeners)
  };
  documentObject.documentElement._ownerDocument = documentObject;
  documentObject.head._ownerDocument = documentObject;
  const parentObject = {
    postMessage(message, targetOrigin) {
      return platform.postMessage?.(message, targetOrigin) || false;
    },
    closed: false,
    opener: null,
    length: 0
  };
  parentObject.self = parentObject;
  parentObject.parent = parentObject;
  parentObject.top = parentObject;
  parentObject.window = parentObject;
  parentObject.frames = parentObject;
  const sessionStore = /* @__PURE__ */ new Map();
  const windowObject = {
    document: documentObject,
    get innerWidth() {
      return live.width;
    },
    set innerWidth(value) {
      live.width = Number(value) || live.width;
    },
    get innerHeight() {
      return live.height;
    },
    set innerHeight(value) {
      live.height = Number(value) || live.height;
    },
    get outerWidth() {
      return live.width;
    },
    get outerHeight() {
      return live.height;
    },
    get devicePixelRatio() {
      return live.pixelRatio;
    },
    screen: {
      width: info.screenWidth ?? live.width,
      height: info.screenHeight ?? live.height,
      availWidth: info.screenWidth ?? live.width,
      availHeight: info.screenHeight ?? live.height
    },
    scrollX: 0,
    scrollY: 0,
    pageXOffset: 0,
    pageYOffset: 0,
    CustomEvent,
    Event,
    KeyboardEvent,
    MouseEvent,
    PointerEvent,
    TouchEvent,
    FocusEvent,
    MessageEvent,
    HTMLElement: UINode,
    Element: UINode,
    Node: UINode,
    HTMLCanvasElement: UINode,
    Image: ShimImage,
    Audio: ShimAudio,
    AudioContext: ShimAudioContext,
    webkitAudioContext: ShimAudioContext,
    URLSearchParams: ShimURLSearchParams,
    getComputedStyle,
    matchMedia: createMediaQueryList,
    location: {
      search: queryToSearch(platform.getLaunchQuery?.() || {}),
      hash: "",
      pathname: "/",
      href: "",
      origin: "",
      reload() {
      },
      replace() {
      },
      assign() {
      }
    },
    parent: parentObject,
    top: parentObject,
    navigator: {
      userAgent: "typora-runtime",
      platform: info.platform || "typora",
      language: "zh-CN",
      languages: ["zh-CN"],
      maxTouchPoints: 5,
      onLine: true,
      vibrate() {
      }
    },
    // Page storage is string-valued and starts empty, like a fresh browser
    // profile. Going through the platform's wx-style storage returned '' for a
    // missing key (JSON.parse('') throws) and shared state with the real page.
    localStorage: storageFrom(),
    sessionStorage: storageFrom(
      (key) => sessionStore.get(key),
      (key, value) => sessionStore.set(key, value),
      (key) => sessionStore.delete(key)
    ),
    addEventListener: addListener(windowListeners),
    removeEventListener: removeListener(windowListeners),
    dispatchEvent: (event) => {
      if (event && event.type === "DOMContentLoaded") domContentLoadedFired = true;
      dispatchTo(documentListeners, event);
      if (!event.cancelBubble && !event.propagationStopped && !isImmediateStopped(event)) dispatchTo(windowListeners, event);
      return !event.defaultPrevented;
    },
    postMessage(message) {
      windowObject.dispatchEvent({ type: "message", data: message, origin: "" });
      return true;
    },
    requestAnimationFrame: (callback) => platform.raf(callback),
    cancelAnimationFrame: (id) => platform.caf(id),
    requestIdleCallback: (callback) => globalThis.setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 16 }), 1),
    cancelIdleCallback: (id) => globalThis.clearTimeout(id),
    // Host timer functions reject a foreign `this` ("Illegal invocation"),
    // so they must be called through wrappers instead of being handed out bare.
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
    setInterval: (...args) => globalThis.setInterval(...args),
    clearInterval: (...args) => globalThis.clearInterval(...args),
    queueMicrotask: (callback) => (globalThis.queueMicrotask ?? ((cb) => Promise.resolve().then(cb)))(callback),
    performance: globalThis.performance || { now: () => platform.now() },
    console: globalThis.console,
    alert() {
    },
    confirm() {
      return true;
    },
    prompt() {
      return null;
    },
    close() {
    },
    open() {
      return null;
    },
    focus() {
    },
    blur() {
    },
    scrollTo() {
    },
    scrollBy() {
    }
  };
  windowObject.window = windowObject;
  windowObject.self = windowObject;
  windowObject.globalThis = windowObject;
  if (!root.parentElement) {
    documentObject.documentElement.appendChild(root);
  }
  root._ownerDocument = documentObject;
  setActiveElementHook((node) => {
    activeElement = node || root;
  });
  const normalizeKeyEvent = (raw = {}, fallbackType = "keydown") => {
    const source = raw && typeof raw === "object" ? raw : {};
    const keyCodeRaw = source.keyCode ?? source.which ?? (typeof source.code === "number" ? source.code : 0);
    const whichRaw = source.which ?? source.keyCode ?? (typeof source.code === "number" ? source.code : 0);
    const keyCode = Number(keyCodeRaw);
    const which = Number(whichRaw);
    const event = {
      type: source.type || fallbackType,
      key: source.key ?? source.keyName ?? "",
      code: typeof source.code === "string" ? source.code : "",
      location: Number(source.location) || 0,
      keyCode: Number.isFinite(keyCode) ? keyCode : 0,
      which: Number.isFinite(which) ? which : 0,
      charCode: Number(source.charCode) || 0,
      altKey: !!source.altKey,
      ctrlKey: !!source.ctrlKey,
      metaKey: !!source.metaKey,
      shiftKey: !!source.shiftKey,
      repeat: !!source.repeat,
      isComposing: !!source.isComposing,
      defaultPrevented: false,
      propagationStopped: false,
      immediatePropagationStopped: false,
      cancelBubble: false,
      target: activeElement || documentObject,
      currentTarget: documentObject,
      timeStamp: source.timeStamp ?? Date.now(),
      get isTrusted() {
        return true;
      },
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
        this.cancelBubble = true;
      },
      stopImmediatePropagation() {
        this.immediatePropagationStopped = true;
        this.stopPropagation();
      },
      getModifierState(name) {
        const key = { Alt: "altKey", Control: "ctrlKey", Meta: "metaKey", Shift: "shiftKey" }[String(name || "")];
        return key ? !!this[key] : false;
      }
    };
    return event;
  };
  platform.onKeyDown?.((raw) => {
    noteKeyboardInput();
    const event = normalizeKeyEvent(raw, "keydown");
    dispatchTo(documentListeners, event);
    if (!event.propagationStopped) dispatchTo(windowListeners, event);
  });
  platform.onKeyUp?.((raw) => {
    const event = normalizeKeyEvent(raw, "keyup");
    dispatchTo(documentListeners, event);
    if (!event.propagationStopped) dispatchTo(windowListeners, event);
  });
  const normalizeMouseEvent = (raw = {}, fallbackType = "mousemove") => {
    const source = raw && typeof raw === "object" ? raw : {};
    const numeric = (value, fallback = 0) => {
      const n = Number(value);
      return Number.isFinite(n) ? n : fallback;
    };
    const clientX = numeric(source.clientX);
    const clientY = numeric(source.clientY);
    return {
      type: source.type || fallbackType,
      clientX,
      clientY,
      screenX: numeric(source.screenX, clientX),
      screenY: numeric(source.screenY, clientY),
      movementX: numeric(source.movementX),
      movementY: numeric(source.movementY),
      offsetX: numeric(source.offsetX, clientX),
      offsetY: numeric(source.offsetY, clientY),
      button: numeric(source.button),
      buttons: numeric(source.buttons),
      detail: numeric(source.detail),
      ctrlKey: !!source.ctrlKey,
      shiftKey: !!source.shiftKey,
      altKey: !!source.altKey,
      metaKey: !!source.metaKey,
      defaultPrevented: false,
      propagationStopped: false,
      immediatePropagationStopped: false,
      cancelBubble: false,
      target: activeElement || documentObject,
      currentTarget: documentObject,
      timeStamp: source.timeStamp ?? Date.now(),
      get isTrusted() {
        return true;
      },
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
        this.cancelBubble = true;
      },
      stopImmediatePropagation() {
        this.immediatePropagationStopped = true;
        this.stopPropagation();
      },
      getModifierState(name) {
        const key = { Alt: "altKey", Control: "ctrlKey", Meta: "metaKey", Shift: "shiftKey" }[String(name || "")];
        return key ? !!this[key] : false;
      }
    };
  };
  const dispatchMouseChannel = (type, raw) => {
    const event = normalizeMouseEvent(raw, type);
    dispatchTo(documentListeners, event);
    if (!event.propagationStopped) dispatchTo(windowListeners, event);
  };
  platform.onMouseMove?.((raw) => dispatchMouseChannel("mousemove", raw));
  platform.onMouseDown?.((raw) => dispatchMouseChannel("mousedown", raw));
  platform.onMouseUp?.((raw) => dispatchMouseChannel("mouseup", raw));
  const documentValue = strict ? strictProxy(documentObject, "document") : documentObject;
  const windowValue = strict ? strictProxy(windowObject, "window", BROWSER_WINDOW_APIS) : windowObject;
  windowObject.document = documentValue;
  documentObject.defaultView = windowValue;
  const fireDomContentLoaded = () => {
    if (globalThis.__typoraDisableLateDomContentLoaded === true) return false;
    if (domContentLoadedFired) return false;
    domContentLoadedFired = true;
    const event = new Event("DOMContentLoaded", { bubbles: true, cancelable: false });
    event.target = documentValue;
    event.currentTarget = documentValue;
    const invoke = (store) => {
      for (const handler of [...store.get("DOMContentLoaded") || []]) {
        if (shouldBreakImmediate(event)) break;
        try {
          if (typeof handler === "function") handler(event);
          else if (handler && typeof handler.handleEvent === "function") handler.handleEvent(event);
        } catch (error) {
          try {
            console.error("[typora] DOMContentLoaded listener error", error);
          } catch {
          }
        }
        if (shouldBreakImmediate(event)) break;
      }
    };
    invoke(documentListeners);
    if (!event.cancelBubble && !event.propagationStopped && !isImmediateStopped(event)) {
      event.currentTarget = windowValue;
      invoke(windowListeners);
    }
    return true;
  };
  const setBubbleField = (event, name, value) => {
    try {
      event[name] = value;
      return;
    } catch {
    }
    try {
      Object.defineProperty(event, name, { value, configurable: true, writable: true, enumerable: true });
    } catch {
    }
  };
  const dispatchBubblePhase = (store, event, currentTarget) => {
    const listeners = store.get(event.type);
    if (!listeners || listeners.size === 0) return;
    setBubbleField(event, "currentTarget", currentTarget);
    for (const handler of [...listeners]) {
      if (shouldBreakImmediate(event)) break;
      if (typeof handler === "function") handler.call(currentTarget, event);
      else if (handler && typeof handler.handleEvent === "function") handler.handleEvent(event);
      if (shouldBreakImmediate(event)) break;
    }
  };
  setEventBubbleTail((event, top) => {
    if (top !== documentObject.documentElement && top !== documentObject.head) return;
    if (event.cancelBubble || event.propagationStopped) return;
    dispatchBubblePhase(documentListeners, event, documentValue);
    if (event.cancelBubble || event.propagationStopped) return;
    dispatchBubblePhase(windowListeners, event, windowValue);
  });
  const embedded = typeof platform.isEmbedded === "function" ? !!platform.isEmbedded() : false;
  if (!embedded) {
    windowObject.parent = windowValue;
    windowObject.top = windowValue;
  }
  const aliases = {
    location: windowObject.location,
    navigator: windowObject.navigator,
    localStorage: windowObject.localStorage,
    sessionStorage: windowObject.sessionStorage,
    requestAnimationFrame: windowObject.requestAnimationFrame,
    cancelAnimationFrame: windowObject.cancelAnimationFrame,
    requestIdleCallback: windowObject.requestIdleCallback,
    cancelIdleCallback: windowObject.cancelIdleCallback,
    matchMedia: windowObject.matchMedia,
    getComputedStyle,
    Image: ShimImage,
    Audio: ShimAudio,
    AudioContext: ShimAudioContext,
    webkitAudioContext: ShimAudioContext,
    CustomEvent,
    Event,
    KeyboardEvent,
    MouseEvent,
    PointerEvent,
    TouchEvent,
    FocusEvent,
    MessageEvent,
    HTMLElement: UINode,
    Element: UINode,
    Node: UINode,
    // three 按 instanceof HTMLCanvasElement/HTMLImageElement 分流 canvas 与
    // DataTexture；wx JSVM 没有该全局时，compat canvas 节点会落到 DataTexture
    // 分支读 .data.slice（节点 .data 是状态对象必炸）。映射到 UINode 后
    // compat canvas 节点 instanceof 成立、走 canvas 分支。浏览器原生存在时不覆盖。
    HTMLCanvasElement: UINode,
    ResizeObserver: ShimResizeObserver,
    IntersectionObserver: ShimIntersectionObserver,
    devicePixelRatio: live.pixelRatio
  };
  aliases.URLSearchParams = ShimURLSearchParams;
  if (options.installGlobals !== false) {
    defineGlobal("document", documentValue, true);
    defineGlobal("window", windowValue, true);
    for (const [key, value] of Object.entries(aliases)) {
      defineGlobal(key, value, options.overwriteGlobals === true);
    }
    for (const [key, read] of Object.entries({ innerWidth: () => live.width, innerHeight: () => live.height })) {
      if (globalThis[key] == null) {
        Object.defineProperty(globalThis, key, { configurable: true, get: read });
      }
    }
  }
  const $ = (selector, scope = documentValue) => scope.querySelector(selector);
  const $$ = (selector, scope = documentValue) => scope.querySelectorAll(selector);
  platform.onShow?.(() => {
    documentObject.hidden = false;
    documentObject.visibilityState = "visible";
    documentObject.dispatchEvent({ type: "visibilitychange", bubbles: false });
    windowObject.dispatchEvent({ type: "focus", bubbles: false });
  });
  platform.onHide?.(() => {
    documentObject.hidden = true;
    documentObject.visibilityState = "hidden";
    documentObject.dispatchEvent({ type: "visibilitychange", bubbles: false });
    windowObject.dispatchEvent({ type: "blur", bubbles: false });
  });
  const setViewport = (viewport = {}) => {
    const prevWidth = live.width;
    const prevHeight = live.height;
    const prevPixelRatio = live.pixelRatio;
    if (viewport.width != null) live.width = viewport.width;
    if (viewport.height != null) live.height = viewport.height;
    if (viewport.pixelRatio != null) live.pixelRatio = viewport.pixelRatio;
    if (viewport.reducedMotion != null) mediaEnv.reducedMotion = viewport.reducedMotion === true;
    if (viewport.colorScheme != null) mediaEnv.colorScheme = String(viewport.colorScheme);
    const mediaChanged = setMediaEnvironment({ width: live.width, height: live.height }, mediaEnv);
    const viewportChanged = mediaChanged || live.width !== prevWidth || live.height !== prevHeight || live.pixelRatio !== prevPixelRatio;
    if (viewportChanged) recordViewportInvalidation(live.width, live.height, live.pixelRatio);
    if (mediaChanged && root) {
      try {
        let top = root;
        while (top && top.parentElement && typeof top.parentElement.invalidateComputed === "function") top = top.parentElement;
        top._computed = null;
        top._computedTouched = true;
        if (typeof top.invalidateComputed === "function") top.invalidateComputed();
        if (typeof root.markDirty === "function") root.markDirty("layout");
      } catch {
      }
    }
    windowObject.dispatchEvent({ type: "resize", width: live.width, height: live.height });
  };
  return { document: documentValue, window: windowValue, $, $$, CustomEvent, getComputedStyle, setViewport, globals: aliases, fireDomContentLoaded };
}
function queryToSearch(query) {
  const pairs = Object.entries(query || {}).map(([key, value]) => encodePart(key) + "=" + encodePart(value));
  return pairs.length ? "?" + pairs.join("&") : "";
}

// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/layout/js.js
var EDGE_ORDER = ["top", "right", "bottom", "left"];
var POSITIONED = /* @__PURE__ */ new Set(["relative", "absolute", "fixed", "sticky"]);
function hasTransformContainingBlock(style) {
  const raw = style && style.transform;
  if (raw == null) return false;
  if (typeof raw === "string") {
    const text = raw.trim().toLowerCase();
    return !!text && text !== "none";
  }
  return Boolean(raw);
}
var EMPTY_SIZE = Object.freeze({ width: 0, minWidth: 0, height: 0 });
var TEXT_INHERIT = [
  "fontStyle",
  "fontWeight",
  "fontSize",
  "fontFamily",
  "lineHeight",
  "letterSpacing",
  "whiteSpace",
  "textTransform",
  "textAlign",
  "direction"
];
function splitArguments(source) {
  const parts = [];
  let depth2 = 0;
  let start = 0;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char === "(") depth2++;
    else if (char === ")") depth2--;
    else if (char === "," && depth2 === 0) {
      parts.push(source.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(source.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part !== "");
}
var LENGTH_CONTEXT = { vw: 0, vh: 0, rem: 16, em: 16 };
function setLengthContext(context = {}) {
  if (context.vw != null) LENGTH_CONTEXT.vw = Number(context.vw) || 0;
  if (context.vh != null) LENGTH_CONTEXT.vh = Number(context.vh) || 0;
  if (context.rem != null) LENGTH_CONTEXT.rem = Number(context.rem) || 16;
  LENGTH_CONTEXT.em = context.em != null ? Number(context.em) || LENGTH_CONTEXT.rem : LENGTH_CONTEXT.rem;
}
function unitLength(token) {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|rem|em|vw|vh|vmin|vmax)?$/i.exec(String(token).trim());
  if (!match) return NaN;
  const value = parseFloat(match[1]);
  switch ((match[2] || "px").toLowerCase()) {
    case "px":
      return value;
    case "rem":
      return value * LENGTH_CONTEXT.rem;
    case "em":
      return value * LENGTH_CONTEXT.em;
    case "vw":
      return value * LENGTH_CONTEXT.vw / 100;
    case "vh":
      return value * LENGTH_CONTEXT.vh / 100;
    case "vmin":
      return value * Math.min(LENGTH_CONTEXT.vw, LENGTH_CONTEXT.vh) / 100;
    case "vmax":
      return value * Math.max(LENGTH_CONTEXT.vw, LENGTH_CONTEXT.vh) / 100;
    default:
      return NaN;
  }
}
function resolveCalc(expression, reference) {
  const source = String(expression).trim();
  let index = 0;
  const skip = () => {
    while (index < source.length && /\s/.test(source[index])) index++;
  };
  const parseFactor = () => {
    skip();
    if (source[index] === "(") {
      index++;
      const value = parseSum2();
      skip();
      if (source[index] === ")") index++;
      return value;
    }
    const match = /^[+-]?(?:\d*\.?\d+)(?:px|%|em|rem|vw|vh|vmin|vmax)?/.exec(source.slice(index));
    if (!match) return NaN;
    index += match[0].length;
    const token = match[0];
    if (token.endsWith("%")) return reference * parseFloat(token) / 100;
    return unitLength(token);
  };
  const parseProduct2 = () => {
    let value = parseFactor();
    for (; ; ) {
      skip();
      const operator = source[index];
      if (operator !== "*" && operator !== "/") return value;
      index++;
      const next = parseFactor();
      value = operator === "*" ? value * next : value / next;
    }
  };
  const parseSum2 = () => {
    let value = parseProduct2();
    for (; ; ) {
      skip();
      const operator = source[index];
      if (operator !== "+" && operator !== "-") return value;
      index++;
      const next = parseProduct2();
      value = operator === "+" ? value + next : value - next;
    }
  };
  const result = parseSum2();
  return Number.isFinite(result) ? result : NaN;
}
function resolveLength(value, reference = 0) {
  if (value == null || value === "") return NaN;
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  const source = String(value).trim();
  if (!source || source === "auto") return NaN;
  const call = /^([a-z-]+)\(([\s\S]*)\)$/i.exec(source);
  if (call) {
    const name = call[1].toLowerCase();
    if (name === "min" || name === "max") {
      const values = splitArguments(call[2]).map((part) => resolveLength(part, reference)).filter((part) => Number.isFinite(part));
      if (!values.length) return NaN;
      return name === "min" ? Math.min(...values) : Math.max(...values);
    }
    if (name === "clamp") {
      const [low, preferred, high] = splitArguments(call[2]).map((part) => resolveLength(part, reference));
      if (![low, preferred, high].every((part) => Number.isFinite(part))) return NaN;
      return Math.max(low, Math.min(preferred, high));
    }
    if (name === "calc") return resolveCalc(call[2], reference);
    if (name === "env" || name === "var") return 0;
    return NaN;
  }
  if (source.endsWith("%")) {
    const percent = parseFloat(source);
    return Number.isFinite(percent) ? reference * percent / 100 : NaN;
  }
  return unitLength(source);
}
function num(value, parentSize = 0, fallback = 0) {
  const resolved = resolveLength(value, parentSize);
  return Number.isFinite(resolved) ? resolved : fallback;
}
function expandSlots(values) {
  const [first, second = first, third = first, fourth = second] = values;
  return [first, second, third, fourth];
}
function edgeTokens(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number") return [value, value, value, value];
  if (typeof value === "string") {
    const parts = value.trim().split(/\s+/).filter((part) => part !== "");
    if (!parts.length) return null;
    return expandSlots(parts);
  }
  if (Array.isArray(value)) {
    const parts = value.filter((part) => part != null && part !== "");
    if (!parts.length) return null;
    return expandSlots(parts);
  }
  if (typeof value === "object") {
    if (value.top == null && value.right == null && value.bottom == null && value.left == null) return null;
    return [value.top ?? null, value.right ?? null, value.bottom ?? null, value.left ?? null];
  }
  return null;
}
function autoSides(style, name) {
  const flags = { top: false, right: false, bottom: false, left: false };
  const tokens = edgeTokens(style[name]);
  if (tokens) {
    for (let index = 0; index < 4; index++) {
      const token = tokens[index];
      flags[EDGE_ORDER[index]] = typeof token === "string" && token.trim().toLowerCase() === "auto";
    }
  }
  for (const side of EDGE_ORDER) {
    const value = style[name + side[0].toUpperCase() + side.slice(1)];
    if (value == null || value === "") continue;
    flags[side] = typeof value === "string" && value.trim().toLowerCase() === "auto";
  }
  return flags;
}
function aspectOf(style) {
  const raw = style.aspectRatio;
  if (raw == null || raw === "") return 0;
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : 0;
  const text = String(raw).trim();
  if (text.includes("/")) {
    const [width, height] = text.split("/").map((part) => parseFloat(part));
    return width > 0 && height > 0 ? width / height : 0;
  }
  const parsed = parseFloat(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}
function lengthOf(value, reference = 0) {
  const resolved = resolveLength(value, reference);
  return Number.isFinite(resolved) ? resolved : null;
}
function withElementEm(style, fn) {
  const size = Number(style && style.fontSize);
  if (!Number.isFinite(size) || size <= 0) return fn();
  const previous = LENGTH_CONTEXT.em;
  LENGTH_CONTEXT.em = size;
  try {
    return fn();
  } finally {
    LENGTH_CONTEXT.em = previous;
  }
}
function styleLength(style, value, reference = 0) {
  return withElementEm(style, () => lengthOf(value, reference));
}
function boxSizingOf(style) {
  return String(style && style.boxSizing || "").trim().toLowerCase() === "border-box" ? "border-box" : "content-box";
}
function frameOf(style, reference) {
  const padding = boxOf(style, "padding", reference);
  const border = borderOf(style, reference);
  return {
    width: padding.left + padding.right + border.left + border.right,
    height: padding.top + padding.bottom + border.top + border.bottom
  };
}
function declaredBorderBox(style, axis, value, reference, frame) {
  const declared = styleLength(style, value, reference);
  if (declared == null) return null;
  if (boxSizingOf(style) === "border-box") return declared;
  return declared + (axis === "w" ? frame.width : frame.height);
}
function lengthAgainst(value, reference) {
  if (value == null || value === "") return null;
  if (reference == null && String(value).includes("%")) return null;
  return lengthOf(value, reference ?? 0);
}
function intrinsicOf(node) {
  const size = node && node.intrinsicSize;
  if (!size || node.nodeType !== 1) return null;
  const width = Number(size.width);
  const height = Number(size.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height, ratio: width / height };
}
function boxOf(style, name, reference) {
  return withElementEm(style, () => {
    const tokens = edgeTokens(style[name]);
    const result = { top: 0, right: 0, bottom: 0, left: 0 };
    if (tokens) {
      for (let index = 0; index < EDGE_ORDER.length; index++) {
        result[EDGE_ORDER[index]] = num(tokens[index], reference);
      }
    }
    for (const side of EDGE_ORDER) {
      const value = style[name + side[0].toUpperCase() + side.slice(1)];
      if (value != null && value !== "") result[side] = num(value, reference);
    }
    return result;
  });
}
function borderOf(style, reference) {
  return withElementEm(style, () => {
    const result = { top: 0, right: 0, bottom: 0, left: 0 };
    const uniform = Number(style.borderWidth);
    const hasUniform = Number.isFinite(uniform) && uniform > 0;
    const sides = { Top: "top", Right: "right", Bottom: "bottom", Left: "left" };
    for (const [key, side] of Object.entries(sides)) {
      const specific = style["border" + key + "Width"];
      if (specific != null && specific !== "") result[side] = num(specific, reference);
      else if (hasUniform) result[side] = uniform;
    }
    return result;
  });
}
function edgeLength(value, reference) {
  if (value == null || value === "" || value === "auto") return null;
  return lengthOf(value, reference);
}
function insetOf(style, referenceWidth, referenceHeight) {
  return withElementEm(style, () => insetOfUnscoped(style, referenceWidth, referenceHeight));
}
function insetOfUnscoped(style, referenceWidth, referenceHeight) {
  const result = { top: null, right: null, bottom: null, left: null };
  const tokens = edgeTokens(style.inset);
  if (tokens) {
    for (let index = 0; index < EDGE_ORDER.length; index++) {
      const side = EDGE_ORDER[index];
      const reference = side === "top" || side === "bottom" ? referenceHeight : referenceWidth;
      result[side] = edgeLength(tokens[index], reference);
    }
  }
  for (const side of EDGE_ORDER) {
    const value = style[side];
    if (value == null || value === "") continue;
    const reference = side === "top" || side === "bottom" ? referenceHeight : referenceWidth;
    result[side] = edgeLength(value, reference);
  }
  return result;
}
function clampDim(style, axis, value, reference) {
  return withElementEm(style, () => clampDimUnscoped(style, axis, value, reference));
}
function clampDimUnscoped(style, axis, value, reference) {
  const min = lengthAgainst(axis === "w" ? style.minWidth : style.minHeight, reference) ?? 0;
  const max = lengthAgainst(axis === "w" ? style.maxWidth : style.maxHeight, reference);
  let size = value;
  if (max != null && size > max) size = max;
  if (size < min) size = min;
  return Math.max(0, size);
}
function resolveSize(style, width, height, referenceWidth, referenceHeight) {
  let w = Math.max(0, width);
  let h = Math.max(0, height);
  const ratio = aspectOf(style);
  if (ratio > 0) {
    if (w <= 0 && h > 0) w = h * ratio;
    else if (h <= 0 && w > 0) h = w / ratio;
  }
  return {
    w: clampDim(style, "w", w, referenceWidth),
    h: clampDim(style, "h", h, referenceHeight)
  };
}
var scratchContext = null;
var scratchDocument;
function heuristicWidth(text, size) {
  let width = 0;
  for (const char of String(text)) {
    if (/\s/.test(char)) width += size * 0.28;
    else if (/[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/.test(char)) width += size;
    else width += size * 0.55;
  }
  return width;
}
function textContext() {
  const doc = globalThis.document;
  if (scratchContext && scratchDocument === doc) return scratchContext;
  scratchDocument = doc;
  scratchContext = null;
  try {
    const canvas = doc && typeof doc.createElement === "function" ? doc.createElement("canvas") : null;
    const context = canvas && typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
    if (context && typeof context.measureText === "function") {
      scratchContext = context;
      return scratchContext;
    }
  } catch {
  }
  scratchContext = {
    font: "400 16px sans-serif",
    measureText(value) {
      const size = parseFloat((/(\d+(?:\.\d+)?)px/.exec(String(this.font)) || [])[1] || "") || 16;
      return {
        width: heuristicWidth(value, size),
        fontBoundingBoxAscent: size * 0.8,
        fontBoundingBoxDescent: size * 0.2,
        actualBoundingBoxAscent: size * 0.8,
        actualBoundingBoxDescent: size * 0.2
      };
    }
  };
  return scratchContext;
}
function inheritedTextStyle(node) {
  const style = {};
  let current = node;
  while (current) {
    const source = current.style || {};
    const computed = current._computed || null;
    for (const key of TEXT_INHERIT) {
      if (style[key] !== void 0) continue;
      let value = source[key];
      if ((value == null || value === "") && computed) value = computed[key];
      if (value != null && value !== "") style[key] = value;
    }
    current = current.parentElement;
  }
  return style;
}
function minTokenWidth(context, text, style) {
  const tokens = String(text).match(/[A-Za-z0-9]+(?:['_-][A-Za-z0-9]+)*|\s+|./gu) || [];
  let widest = 0;
  for (const token of tokens) {
    if (/^\s+$/.test(token)) continue;
    widest = Math.max(widest, measureTextCached(context, token, style, 0));
  }
  return widest;
}
function measureRun(text, style, maxWidth = 0) {
  const context = textContext();
  const content = String(text);
  const width = measureTextCached(context, content, style, 0);
  const primary = runBox(style);
  const explicit = lineHeightPx(style);
  const box = explicit == null ? runStrut(style, content) : primary;
  const lineHeight = explicit != null ? explicit : box.height;
  const lines = maxWidth > 0 ? wrapLines(context, content, style, maxWidth) : String(content).split("\n");
  return {
    width,
    minWidth: style.whiteSpace === "nowrap" ? width : minTokenWidth(context, content, style),
    height: lineHeight * Math.max(1, lines.length),
    lineHeight,
    ascent: box.ascent,
    descent: box.descent
  };
}
var CJK_TEXT_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;
var fontBoxCache = /* @__PURE__ */ new Map();
function resolveFontSize(value, parentSize = 16) {
  if (value == null || value === "") return parentSize;
  if (typeof value === "number") return Number.isFinite(value) ? value : parentSize;
  const text = String(value).trim();
  if (!text) return parentSize;
  const number = parseFloat(text);
  if (!Number.isFinite(number)) return parentSize;
  if (text.endsWith("em")) return parentSize * number;
  if (text.endsWith("%")) return parentSize * number / 100;
  if (text.endsWith("rem")) return number * 16;
  return number;
}
function fontSizeOf(node) {
  const own = (node.style || {}).fontSize;
  const parent = node.parentElement;
  const parentSize = parent ? fontSizeOf(parent) : 16;
  if (own != null && own !== "") return resolveFontSize(own, parentSize);
  const computed = node._computed && node._computed.fontSize;
  if (computed != null && computed !== "" && !/(em|rem|%)$/i.test(String(computed).trim())) {
    return resolveFontSize(computed, parentSize);
  }
  return parentSize;
}
function resolveInheritedLength(node, property) {
  let current = node;
  while (current) {
    const declared = (current.style || {})[property];
    const raw = current.nodeType === 1 && current._computed ? current._computed[property] : void 0;
    const relative = raw != null && raw !== "" && /(em|rem|%)$/i.test(String(raw).trim());
    const computed = raw != null && raw !== "" && (!relative || declaresProperty(current, property)) ? raw : void 0;
    const value = declared != null && declared !== "" ? declared : computed != null && computed !== "" ? computed : void 0;
    if (value != null && value !== "") {
      const text = String(value).trim();
      const number = parseFloat(text);
      if (!Number.isFinite(number)) return 0;
      if (text.endsWith("em")) return number * fontSizeOf(current);
      if (text.endsWith("%")) return number * fontSizeOf(current) / 100;
      if (text.endsWith("rem")) return number * 16;
      return number;
    }
    current = current.parentElement;
  }
  return 0;
}
function resolvedTextStyle(node) {
  const style = inheritedTextStyle(node);
  style.fontSize = fontSizeOf(node);
  style.letterSpacing = resolveInheritedLength(node, "letterSpacing") + "px";
  return style;
}
function fontBox(style) {
  const font = fontString(style);
  const cached = fontBoxCache.get(font);
  if (cached) return cached;
  const context = textContext();
  let ascent = NaN;
  let descent = NaN;
  try {
    context.font = font;
    const metrics = context.measureText("H");
    ascent = Number(metrics.fontBoundingBoxAscent);
    descent = Number(metrics.fontBoundingBoxDescent);
    if (!Number.isFinite(ascent) || !Number.isFinite(descent)) {
      ascent = Number(metrics.actualBoundingBoxAscent);
      descent = Number(metrics.actualBoundingBoxDescent);
    }
  } catch {
    ascent = NaN;
    descent = NaN;
  }
  const size = Number(style.fontSize) || 16;
  if (!Number.isFinite(ascent)) ascent = size * 0.8;
  if (!Number.isFinite(descent)) descent = size * 0.2;
  ascent = Math.round(ascent);
  descent = Math.round(descent);
  let xHeight = NaN;
  try {
    xHeight = Number(context.measureText("x").actualBoundingBoxAscent);
  } catch {
    xHeight = NaN;
  }
  if (!Number.isFinite(xHeight) || xHeight <= 0) xHeight = ascent * 0.5;
  const box = { ascent, descent, height: ascent + descent, xHeight };
  if (fontBoxCache.size > 2e3) fontBoxCache.clear();
  fontBoxCache.set(font, box);
  return box;
}
var fontLineHeightProvider = null;
var fontLineHeightCache = /* @__PURE__ */ new Map();
function setFontLineHeightProvider(provider) {
  fontLineHeightProvider = typeof provider === "function" ? provider : null;
  fontLineHeightCache.clear();
}
function normalMetrics(style, sample) {
  const font = fontString(style);
  const key = font + "|" + sample;
  if (fontLineHeightCache.has(key)) return fontLineHeightCache.get(key);
  let metrics = null;
  try {
    const measured = fontLineHeightProvider ? fontLineHeightProvider(font, sample) : null;
    if (typeof measured === "number" && Number.isFinite(measured) && measured > 0) {
      metrics = { height: measured, ascent: null };
    } else if (measured && Number.isFinite(measured.height) && measured.height > 0) {
      const ascent = Number.isFinite(measured.ascent) ? measured.ascent : null;
      metrics = { height: measured.height, ascent };
    }
  } catch {
    metrics = null;
  }
  if (fontLineHeightCache.size > 2e3) fontLineHeightCache.clear();
  fontLineHeightCache.set(key, metrics);
  return metrics;
}
function runStrut(style, text) {
  const box = fontBox(style);
  if (!CJK_TEXT_RE.test(String(text == null ? "" : text))) return box;
  const metrics = normalMetrics(style, "\u4E2D");
  if (!metrics || metrics.height <= box.height) return box;
  const ascent = metrics.ascent != null ? metrics.ascent : box.ascent + (metrics.height - box.height) / 2;
  return { ascent, descent: metrics.height - ascent, height: metrics.height };
}
function runBox(style) {
  return fontBox(style);
}
function lineHeightPx(style) {
  const raw = style.lineHeight;
  if (raw == null || raw === "" || raw === "normal") return null;
  if (typeof raw === "number") return raw;
  const text = String(raw).trim();
  const number = parseFloat(text);
  if (!Number.isFinite(number)) return null;
  const size = Number(style.fontSize) || 16;
  if (text.endsWith("%")) return size * number / 100;
  if (text.endsWith("em")) return size * number;
  if (/^[-.\d]+$/.test(text)) return size * number;
  return number;
}
function strutOf(style) {
  const box = fontBox(style);
  const explicit = lineHeightPx(style);
  if (explicit == null) {
    return { ascent: box.ascent, descent: box.descent, height: box.height, xHeight: box.xHeight };
  }
  const half = (explicit - box.height) / 2;
  return { ascent: box.ascent + half, descent: box.descent + half, height: explicit, xHeight: box.xHeight };
}
function tokenizeTracks(source) {
  const text = String(source).trim();
  const tokens = [];
  let depth2 = 0;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === "(") depth2++;
    else if (char === ")") depth2--;
    else if (/\s/.test(char) && depth2 === 0) {
      if (index > start) tokens.push(text.slice(start, index));
      start = index + 1;
    }
  }
  if (text.length > start) tokens.push(text.slice(start));
  return tokens.filter((token) => token !== "");
}
function parseTrack(token) {
  const source = String(token).trim();
  const minmax = /^minmax\(\s*([^,]+),([\s\S]+)\)$/i.exec(source);
  if (minmax) return { min: minmax[1].trim(), max: minmax[2].trim() };
  if (/^[\d.]+fr$/i.test(source)) return { min: "auto", max: source };
  if (source === "auto") return { min: "auto", max: "auto" };
  if (source === "min-content" || source === "max-content") return { min: source, max: source };
  return { min: source, max: source };
}
function expandTrackToken(token) {
  const repeat = /^repeat\(\s*(\d+)\s*,([\s\S]+)\)$/i.exec(String(token).trim());
  if (repeat) {
    const count = Number(repeat[1]);
    const inner = tokenizeTracks(repeat[2]).flatMap(expandTrackToken);
    const out = [];
    for (let index = 0; index < count; index++) {
      for (const track of inner) out.push({ ...track });
    }
    return out;
  }
  return [parseTrack(token)];
}
function parseTrackList(value) {
  if (value == null || value === "") return null;
  if (Array.isArray(value)) {
    const tracks2 = [];
    for (const entry of value) {
      if (entry == null) continue;
      if (typeof entry === "string") tracks2.push(...expandTrackToken(entry));
      else if (typeof entry === "object") {
        if (entry.min != null || entry.max != null) tracks2.push({ min: entry.min ?? "auto", max: entry.max ?? "auto" });
        else tracks2.push(parseTrack(String(entry)));
      }
    }
    return tracks2.length ? tracks2 : null;
  }
  if (typeof value === "object") {
    if (value.min != null || value.max != null) return [{ min: value.min ?? "auto", max: value.max ?? "auto" }];
    return null;
  }
  const tokens = tokenizeTracks(value);
  const tracks = tokens.flatMap(expandTrackToken);
  return tracks.length ? tracks : null;
}
var isFlexTrack = (track) => String(track.max).endsWith("fr") || String(track.min).endsWith("fr");
var isAutoTrack = (track) => track.min === "auto" && (track.max === "auto" || track.max === "max-content");
var frValue = (track) => parseFloat(String(track.max).endsWith("fr") ? track.max : track.min) || 1;
function trackLength(value, reference, fallback = 0) {
  if (value == null) return fallback;
  const text = String(value).trim();
  if (!text || text === "auto" || text === "min-content" || text === "max-content" || text.endsWith("fr")) {
    return fallback;
  }
  const resolved = resolveLength(text, reference);
  return Number.isFinite(resolved) ? resolved : fallback;
}
function parseGridLine(value) {
  if (value == null || value === "") return { start: null, span: 1 };
  if (typeof value === "number") return { start: value, span: 1 };
  if (typeof value === "object") return { start: value.start ?? value.line ?? null, span: 1 };
  const text = String(value).trim();
  if (!text || text === "auto") return { start: null, span: 1 };
  const parts = text.split("/").map((part) => part.trim());
  const parseSide = (part) => {
    if (!part || part === "auto") return null;
    const span = /^span\s+(\d+)$/i.exec(part);
    if (span) return { span: Number(span[1]) };
    const numeric = parseFloat(part);
    return Number.isFinite(numeric) ? numeric : null;
  };
  const start = parseSide(parts[0]);
  const end = parts.length > 1 ? parseSide(parts[1]) : null;
  if (start && typeof start === "object") return { start: null, span: start.span };
  if (typeof start === "number" && typeof end === "number") {
    return { start, span: Math.max(1, end - start) };
  }
  if (end && typeof end === "object") return { start: typeof start === "number" ? start : null, span: end.span };
  return { start: typeof start === "number" ? start : null, span: 1 };
}
function gapPair(style) {
  const raw = style.gap;
  let row = null;
  let column = null;
  if (raw != null && typeof raw === "object" && !Array.isArray(raw)) {
    row = raw.row ?? raw.height ?? null;
    column = raw.column ?? raw.width ?? null;
  } else if (typeof raw === "string" && raw.trim().split(/\s+/).length > 1) {
    const parts = raw.trim().split(/\s+/);
    row = parts[0];
    column = parts[1];
  } else if (raw != null) {
    row = raw;
    column = raw;
  }
  if (style.rowGap != null) row = style.rowGap;
  if (style.columnGap != null) column = style.columnGap;
  return { row, column };
}
function gridGap(style, reference) {
  const pair = gapPair(style);
  return {
    row: pair.row == null ? 0 : num(pair.row, reference),
    column: pair.column == null ? 0 : num(pair.column, reference)
  };
}
function normalizeDisplay(value) {
  const name = String(value || "").toLowerCase();
  if (name === "none") return "none";
  if (name === "inline") return "inline";
  if (name === "inline-block") return "inline-block";
  if (name === "inline-flex") return "inline-flex";
  if (name === "inline-grid") return "inline-grid";
  if (name === "flex") return "flex";
  if (name === "grid") return "grid";
  if (name === "table" || name === "inline-table") return "table";
  if (name === "table-row") return "table-row";
  if (name === "table-cell") return "table-cell";
  if (name === "table-row-group" || name === "table-header-group" || name === "table-footer-group") return "table-row-group";
  return "block";
}
function displayKind(node) {
  if (!node) return "block";
  if (node.nodeType === 3) return "inline";
  const declared = layoutStyleOf(node).display;
  if (declared != null && declared !== "") return normalizeDisplay(declared);
  return normalizeDisplay(defaultDisplay(node.tagName));
}
function outerDisplay(node) {
  const kind = displayKind(node);
  if (kind === "inline") return "block";
  if (kind === "inline-block") return "block";
  if (kind === "inline-flex") return "flex";
  if (kind === "inline-grid") return "grid";
  if (kind === "table") return "table";
  if (kind === "table-row" || kind === "table-cell" || kind === "table-row-group") return "block";
  return kind;
}
function isInlineLevel(node) {
  if (!node) return false;
  if (node.nodeType === 3) return true;
  const kind = displayKind(node);
  return kind === "inline" || kind === "inline-block" || kind === "inline-flex" || kind === "inline-grid";
}
function isForcedBreak(node) {
  if (!node || node.nodeType === 3) return false;
  return String(node.tagName || "").toUpperCase() === "BR";
}
var isColumnFlow = (style) => String(style.flexDirection || "row").startsWith("column");
var measureCache2 = null;
function contentItems(node) {
  const items = [];
  const own = String(node._text || "");
  const visibleChildren = [];
  for (const child of node._children || []) {
    if (child.nodeType === 3) {
      if (String(child._text || "").trim()) visibleChildren.push(child);
    } else if (child.visible) {
      const position = String(layoutStyleOf(child).position || "static");
      if (position === "absolute" || position === "fixed") continue;
      visibleChildren.push(child);
    }
  }
  if (own.trim() && !visibleChildren.length) {
    items.push({ node, text: own });
    return items;
  }
  if (own.trim()) items.push({ node, text: own });
  for (const child of visibleChildren) items.push({ node: child, text: child.nodeType === 3 ? String(child._text) : null });
  return items;
}
function flexBasisRaw(style, sizeProperty) {
  const basis = style.flexBasis;
  if (basis != null && basis !== "" && String(basis).toLowerCase() !== "auto") return basis;
  return style[sizeProperty];
}
function flexItemMainSize(item, available, reference, column) {
  const childStyle = layoutStyleOf(item.node);
  const raw = column ? flexBasisRaw(childStyle, "height") : flexBasisRaw(childStyle, "width");
  const declared = lengthOf(raw, reference);
  const size = itemSize(item, available);
  if (column) return { width: size.width, height: declared != null ? declared : size.height };
  return { width: declared != null ? declared : size.width, height: size.height };
}
function itemMargin(node, reference) {
  return boxOf(layoutStyleOf(node), "margin", reference);
}
function itemSize(item, availableWidth) {
  if (item.text != null) {
    const text = String(item.text).trim();
    if (!text) return EMPTY_SIZE;
    const style = resolvedTextStyle(item.node);
    const run = measureRun(text, style, availableWidth);
    return { width: run.width, minWidth: run.minWidth, height: run.height };
  }
  return measureNode(item.node, availableWidth);
}
function measureTextNode(node, availableWidth) {
  const text = String(node._text || "").trim();
  if (!text) return EMPTY_SIZE;
  const style = resolvedTextStyle(node);
  const run = measureRun(text, style, availableWidth);
  return { width: run.width, minWidth: run.minWidth, height: run.height };
}
function contentMaxWidth(node, style, limit, items = contentItems(node)) {
  const display = outerDisplay(node);
  if (display === "grid") return gridMeasureWidth(node, style, limit, items);
  if (display === "table") {
    const plan = tablePlan(node, null, 0, limit);
    return {
      width: plan.maxWidths.reduce((sum, value) => sum + value, 0),
      minWidth: plan.minWidths.reduce((sum, value) => sum + value, 0)
    };
  }
  if (display === "block") {
    let width2 = 0;
    let minWidth2 = 0;
    for (const segment of blockSegments(flowChildren(node))) {
      if (segment.type === "inline") {
        const run = inlineRunMaxWidth(node, segment._children, resolvedTextStyle(node), limit);
        width2 = Math.max(width2, run.width);
        minWidth2 = Math.max(minWidth2, run.minWidth);
        continue;
      }
      const size = measureNode(segment.node, limit);
      const margin = itemMargin(segment.node, limit);
      width2 = Math.max(width2, size.width + margin.left + margin.right);
      minWidth2 = Math.max(minWidth2, size.minWidth + margin.left + margin.right);
    }
    return { width: width2, minWidth: minWidth2 };
  }
  const column = display !== "flex" || isColumnFlow(style);
  const pair = gapPair(style);
  const gapValue = num(column ? pair.row : pair.column, limit, 0);
  let width = 0;
  let minWidth = 0;
  let seen = 0;
  for (const item of items) {
    const size = itemSize(item, limit);
    const childStyle = layoutStyleOf(item.node);
    const basis = column ? null : lengthOf(flexBasisRaw(childStyle, "width"), limit);
    const main = basis != null ? basis : size.width;
    const margin = itemMargin(item.node, limit);
    const outer = main + margin.left + margin.right;
    const outerMin = (size.minWidth ?? main) + margin.left + margin.right;
    if (column) {
      width = Math.max(width, outer);
      minWidth = Math.max(minWidth, outerMin);
    } else {
      width += outer + (seen ? gapValue : 0);
      minWidth += outerMin + (seen ? gapValue : 0);
    }
    seen++;
  }
  return { width, minWidth };
}
function shrinkToFitBlock(node) {
  const tag = String(node && node.tagName || "").toUpperCase();
  return tag === "BUTTON" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA";
}
function usedBlockWidth(node, availableWidth) {
  const style = layoutStyleOf(node);
  const avail = Math.max(0, availableWidth);
  const padding = boxOf(style, "padding", avail);
  const border = borderOf(style, avail);
  const frame = { width: padding.left + padding.right + border.left + border.right };
  const declared = declaredBorderBox(style, "w", style.width, avail, frame);
  const width = clampDim(style, "w", declared == null ? avail : declared, avail);
  return Math.max(0, width - frame.width);
}
function marginsCollapseThrough(node, style) {
  if (!node || node.nodeType !== 1) return false;
  if (outerDisplay(node) !== "block") return false;
  const position = String(style.position || "static");
  if (position === "absolute" || position === "fixed") return false;
  if (String(style.float || "none") !== "none") return false;
  const padding = boxOf(style, "padding", 0);
  const border = borderOf(style, 0);
  if (padding.top || padding.bottom || border.top || border.bottom) return false;
  const overflow = String(style.overflow || "visible");
  if (overflow !== "visible") return false;
  return true;
}
function collapsedMargins(node, reference, depth2 = 0) {
  const style = layoutStyleOf(node);
  const own = boxOf(style, "margin", reference);
  if (depth2 > 8 || !marginsCollapseThrough(node, style)) return { top: own.top, bottom: own.bottom };
  const segments = blockSegments(flowChildren(node));
  const first = segments.find((segment) => segment.type === "block");
  const last = [...segments].reverse().find((segment) => segment.type === "block");
  return {
    top: first ? Math.max(own.top, collapsedMargins(first.node, reference, depth2 + 1).top) : own.top,
    bottom: last ? Math.max(own.bottom, collapsedMargins(last.node, reference, depth2 + 1).bottom) : own.bottom
  };
}
function contentHeightAt(node, style, contentWidth, items = contentItems(node)) {
  const display = outerDisplay(node);
  if (display === "grid") return gridMeasureHeight(node, style, contentWidth, items);
  if (display === "table") {
    const plan = tablePlan(node, null, contentWidth, contentWidth);
    return tableContentHeight(plan.rows, plan.widths);
  }
  if (display === "block") {
    const pair2 = gapPair(style);
    const gapValue2 = num(pair2.row, contentWidth, 0);
    const segments = blockSegments(flowChildren(node));
    const blocks = segments.filter((segment) => segment.type === "block");
    const through = blocks.length > 0 && marginsCollapseThrough(node, style);
    let height2 = 0;
    let seen = 0;
    let previousBottom = null;
    for (const segment of segments) {
      if (segment.type === "inline") {
        height2 += inlineRunMetrics(node, segment._children, resolvedTextStyle(node), contentWidth).height + (seen ? gapValue2 : 0);
        seen++;
        previousBottom = 0;
        continue;
      }
      const size = measureNode(segment.node, contentWidth, usedBlockWidth(segment.node, contentWidth));
      const margin = itemMargin(segment.node, contentWidth);
      const isFirst = through && segment === blocks[0];
      const isLast = through && segment === blocks[blocks.length - 1];
      const top = isFirst ? 0 : margin.top;
      const gap = seen ? gapValue2 : 0;
      const before = previousBottom == null ? top : gap > 0 ? previousBottom + top : Math.max(previousBottom, top);
      height2 += before + size.height;
      previousBottom = isLast ? 0 : margin.bottom;
      seen++;
    }
    if (!through && previousBottom) height2 += previousBottom;
    return height2;
  }
  const column = display !== "flex" || isColumnFlow(style);
  const pair = gapPair(style);
  const gapValue = num(column ? pair.row : pair.column, contentWidth, 0);
  const wrapping = display === "flex" && !column && (style.flexWrap === "wrap" || style.flexWrap === "wrap-reverse");
  const lineGap = num(column ? pair.column : pair.row, contentWidth, 0);
  if (wrapping && contentWidth > 0) {
    const lines = [];
    let lineItems = [];
    let used = 0;
    for (const item of items) {
      const size = flexItemMainSize(item, contentWidth, contentWidth, false);
      const margin = itemMargin(item.node, contentWidth);
      const outer = size.width + margin.left + margin.right;
      if (lineItems.length && used + gapValue + outer > contentWidth + 1e-6) {
        lines.push(lineItems);
        lineItems = [];
        used = 0;
      }
      used += (lineItems.length ? gapValue : 0) + outer;
      lineItems.push({ size, margin });
    }
    if (lineItems.length) lines.push(lineItems);
    let height2 = 0;
    for (let index = 0; index < lines.length; index++) {
      let lineHeight = 0;
      for (const entry of lines[index]) {
        lineHeight = Math.max(lineHeight, entry.size.height + entry.margin.top + entry.margin.bottom);
      }
      height2 += lineHeight + (index ? lineGap : 0);
    }
    return height2;
  }
  if (column) {
    let height2 = 0;
    let seen = 0;
    for (const item of items) {
      const size = flexItemMainSize(item, contentWidth, contentWidth, true);
      const margin = itemMargin(item.node, contentWidth);
      height2 += size.height + margin.top + margin.bottom + (seen ? gapValue : 0);
      seen++;
    }
    return height2;
  }
  let height = 0;
  for (const item of items) {
    const size = itemSize(item, contentWidth);
    const margin = itemMargin(item.node, contentWidth);
    height = Math.max(height, size.height + margin.top + margin.bottom);
  }
  return height;
}
function computeMeasure(node, availableWidth, forcedWidth, availableHeight) {
  if (!node) return EMPTY_SIZE;
  if (node.nodeType === 3) return measureTextNode(node, availableWidth);
  if (!node.visible) return EMPTY_SIZE;
  const style = layoutStyleOf(node);
  const avail = Math.max(0, availableWidth);
  const availHeight = availableHeight == null ? null : Math.max(0, availableHeight);
  const heightRef = availHeight ?? null;
  const padding = boxOf(style, "padding", avail);
  const border = borderOf(style, avail);
  const frameWidth = padding.left + padding.right + border.left + border.right;
  const frameHeight = padding.top + padding.bottom + border.top + border.bottom;
  const contentBox = boxSizingOf(style) === "content-box";
  const declaredWidthRaw = styleLength(style, style.width, avail);
  const declaredHeightRaw = withElementEm(style, () => lengthAgainst(style.height, heightRef));
  const declaredWidth = declaredWidthRaw == null ? null : declaredWidthRaw + (contentBox ? frameWidth : 0);
  const declaredHeight = declaredHeightRaw == null ? null : declaredHeightRaw + (contentBox ? frameHeight : 0);
  const limit = avail > 0 ? Math.max(0, avail - frameWidth) : 0;
  const replaced = intrinsicOf(node);
  if (replaced) {
    const ratio2 = aspectOf(style) || replaced.ratio;
    let width2;
    if (forcedWidth != null) width2 = Math.max(0, forcedWidth);
    else if (declaredWidth != null) width2 = declaredWidth;
    else if (declaredHeight != null) width2 = Math.max(0, declaredHeight - frameHeight) * ratio2 + frameWidth;
    else width2 = replaced.width + frameWidth;
    let height2;
    if (declaredHeight != null) height2 = declaredHeight;
    else if (declaredWidth != null || forcedWidth != null) {
      height2 = Math.max(0, width2 - frameWidth) / ratio2 + frameHeight;
    } else height2 = replaced.height + frameHeight;
    width2 = clampDim(style, "w", width2, avail);
    height2 = clampDim(style, "h", height2, heightRef);
    return { width: width2, minWidth: Math.min(width2, replaced.width + frameWidth), height: height2 };
  }
  let contentWidth;
  if (forcedWidth != null) contentWidth = Math.max(0, forcedWidth - frameWidth);
  else if (declaredWidth != null) contentWidth = Math.max(0, declaredWidth - frameWidth);
  else {
    const intrinsic = contentMaxWidth(node, style, limit);
    contentWidth = limit > 0 ? Math.min(intrinsic.width, limit) : intrinsic.width;
  }
  let contentHeight;
  if (declaredHeight != null) contentHeight = Math.max(0, declaredHeight - frameHeight);
  else contentHeight = contentHeightAt(node, style, contentWidth);
  let width = forcedWidth != null ? forcedWidth : declaredWidth != null ? declaredWidth : contentWidth + frameWidth;
  let height = declaredHeight != null ? declaredHeight : contentHeight + frameHeight;
  const ratio = aspectOf(style);
  if (ratio > 0) {
    if (declaredWidth == null && declaredHeight != null) width = height * ratio;
    else if (declaredHeight == null && declaredWidth != null) height = width / ratio;
  }
  width = clampDim(style, "w", width, avail);
  height = clampDim(style, "h", height, heightRef);
  return { width, minWidth: Math.min(width, contentWidth + frameWidth), height };
}
function measureNode(node, availableWidth = 0, forcedWidth, availableHeight) {
  if (!measureCache2) return computeMeasure(node, availableWidth, forcedWidth, availableHeight);
  let perNode = measureCache2.get(node);
  if (!perNode) {
    perNode = /* @__PURE__ */ new Map();
    measureCache2.set(node, perNode);
  }
  const key = Math.round(availableWidth * 64) / 64 + "|" + (forcedWidth == null ? "" : Math.round(forcedWidth * 64) / 64) + "|" + (availableHeight == null ? "" : Math.round(availableHeight * 64) / 64);
  const cached = perNode.get(key);
  if (cached) return cached;
  const size = computeMeasure(node, availableWidth, forcedWidth, availableHeight);
  perNode.set(key, size);
  return size;
}
function placeGridItems(items, columnCount) {
  const occupied = /* @__PURE__ */ new Set();
  const key = (row, column) => row + ":" + column;
  const fits = (row, column, rowSpan, columnSpan) => {
    for (let r = row; r < row + rowSpan; r++) {
      for (let c = column; c < column + columnSpan; c++) {
        if (c < 0 || c >= columnCount) return false;
        if (occupied.has(key(r, c))) return false;
      }
    }
    return true;
  };
  const occupy = (placedItem) => {
    for (let r = placedItem.row; r < placedItem.row + placedItem.rowSpan; r++) {
      for (let c = placedItem.column; c < placedItem.column + placedItem.columnSpan; c++) {
        occupied.add(key(r, c));
      }
    }
  };
  const pending = items.map((item) => {
    const style = layoutStyleOf(item.node);
    const columnLine = parseGridLine(style.gridColumn ?? style.gridColumnStart);
    const rowLine = parseGridLine(style.gridRow ?? style.gridRowStart);
    const columnSpan = Math.max(1, columnLine.span || 1);
    const rowSpan = Math.max(1, rowLine.span || 1);
    return {
      item,
      columnStart: columnLine.start != null ? columnLine.start - 1 : null,
      rowStart: rowLine.start != null ? rowLine.start - 1 : null,
      columnSpan: Math.min(columnSpan, columnCount),
      rowSpan,
      column: 0,
      row: 0
    };
  });
  const placed = [];
  const settle = (entry) => {
    placed.push(entry);
    occupy(entry);
  };
  for (const entry of pending) {
    if (entry.rowStart == null) continue;
    if (entry.columnStart != null) {
      let row = entry.rowStart;
      while (!fits(row, entry.columnStart, entry.rowSpan, entry.columnSpan)) row++;
      entry.row = row;
      entry.column = entry.columnStart;
      settle(entry);
      continue;
    }
    let column = 0;
    while (column < columnCount && !fits(entry.rowStart, column, entry.rowSpan, entry.columnSpan)) column++;
    entry.row = entry.rowStart;
    entry.column = column < columnCount ? column : 0;
    settle(entry);
  }
  for (const entry of pending) {
    if (entry.rowStart != null) continue;
    if (entry.columnStart != null) {
      let row2 = 0;
      while (!fits(row2, entry.columnStart, entry.rowSpan, entry.columnSpan)) row2++;
      entry.row = row2;
      entry.column = entry.columnStart;
      settle(entry);
      continue;
    }
    let row = 0;
    let column = 0;
    for (; ; ) {
      if (column + entry.columnSpan > columnCount) {
        row++;
        column = 0;
        continue;
      }
      if (fits(row, column, entry.rowSpan, entry.columnSpan)) break;
      column++;
    }
    entry.row = row;
    entry.column = column;
    settle(entry);
  }
  return placed;
}
function solveGridColumns(tracks, placed, contentWidth, gap) {
  const sizes = tracks.map((track) => {
    if (isFlexTrack(track) || isAutoTrack(track)) return 0;
    return trackLength(track.max, contentWidth, 0);
  });
  const autoIndexes = [];
  tracks.forEach((track, index) => {
    if (isAutoTrack(track)) autoIndexes.push(index);
  });
  for (const entry of placed) {
    if (entry.columnSpan !== 1) continue;
    if (!autoIndexes.includes(entry.column)) continue;
    const size = measureNode(entry.item.node, contentWidth > 0 ? contentWidth : 0);
    const margin = itemMargin(entry.item.node, contentWidth);
    sizes[entry.column] = Math.max(sizes[entry.column], size.width + margin.left + margin.right);
  }
  const total = () => sizes.reduce((sum, size) => sum + size, 0) + gap * Math.max(0, sizes.length - 1);
  let free = contentWidth > 0 ? contentWidth - total() : 0;
  const frTotal = tracks.reduce((sum, track) => sum + (isFlexTrack(track) ? frValue(track) : 0), 0);
  if (frTotal > 0 && free > 0) {
    tracks.forEach((track, index) => {
      if (!isFlexTrack(track)) return;
      const min = trackLength(track.min, contentWidth, 0);
      sizes[index] = Math.max(min, free * frValue(track) / frTotal);
    });
    free = contentWidth > 0 ? contentWidth - total() : 0;
  }
  if (free > 0 && autoIndexes.length) {
    const share = free / autoIndexes.length;
    for (const index of autoIndexes) sizes[index] += share;
  }
  return sizes;
}
function solveGridRows(tracks, placed, columnSizes, contentWidth, gap, stretch = true) {
  const rowCount = placed.reduce((max, entry) => Math.max(max, entry.row + entry.rowSpan), 0);
  const sizes = [];
  for (let index = 0; index < rowCount; index++) {
    const track = tracks && tracks[index];
    sizes.push(track && !isFlexTrack(track) && !isAutoTrack(track) ? trackLength(track.max, contentWidth, 0) : 0);
  }
  for (const entry of placed) {
    if (entry.rowSpan !== 1) continue;
    let width = 0;
    for (let c = entry.column; c < entry.column + entry.columnSpan; c++) {
      width += columnSizes[c] ?? 0;
    }
    width += gap * Math.max(0, entry.columnSpan - 1);
    const size = measureNode(entry.item.node, width, stretch ? width : void 0);
    const margin = itemMargin(entry.item.node, width);
    sizes[entry.row] = Math.max(sizes[entry.row], size.height + margin.top + margin.bottom);
  }
  for (const entry of placed) {
    if (entry.rowSpan === 1) continue;
    let width = 0;
    for (let c = entry.column; c < entry.column + entry.columnSpan; c++) width += columnSizes[c] ?? 0;
    width += gap * Math.max(0, entry.columnSpan - 1);
    const size = measureNode(entry.item.node, width, stretch ? width : void 0);
    const margin = itemMargin(entry.item.node, width);
    const needed = size.height + margin.top + margin.bottom;
    let available = gap * Math.max(0, entry.rowSpan - 1);
    for (let r = entry.row; r < entry.row + entry.rowSpan; r++) available += sizes[r] ?? 0;
    if (needed > available) {
      const extra = (needed - available) / entry.rowSpan;
      for (let r = entry.row; r < entry.row + entry.rowSpan; r++) sizes[r] = (sizes[r] ?? 0) + extra;
    }
  }
  return sizes;
}
function gridMeasureWidth(node, style, limit, items) {
  const columnTracks = parseTrackList(style.gridTemplateColumns) || [{ min: "auto", max: "auto" }];
  const placed = placeGridItems(items, columnTracks.length);
  const gap = gridGap(style, limit);
  const columns = solveGridColumns(columnTracks, placed, limit, gap.column);
  return {
    width: columns.reduce((sum, size) => sum + size, 0) + gap.column * Math.max(0, columns.length - 1),
    minWidth: columns.reduce((sum, size) => sum + size, 0)
  };
}
function gridMeasureHeight(node, style, contentWidth, items) {
  const columnTracks = parseTrackList(style.gridTemplateColumns) || [{ min: "auto", max: "auto" }];
  const rowTracks = parseTrackList(style.gridTemplateRows);
  const placed = placeGridItems(items, columnTracks.length);
  const gap = gridGap(style, contentWidth);
  const columns = solveGridColumns(columnTracks, placed, contentWidth, gap.column);
  const rows = solveGridRows(rowTracks, placed, columns, contentWidth, gap.row);
  return rows.reduce((sum, size) => sum + size, 0) + gap.row * Math.max(0, rows.length - 1);
}
function collapseWhiteSpace(text) {
  return String(text || "").replace(/[\t\n\r\f ]+/g, " ");
}
function splitWords(text) {
  return String(text || "").match(/[A-Za-z0-9]+(?:['_-][A-Za-z0-9]+)*| |./gu) || [];
}
function textAlignOf(style) {
  const raw = String(style.textAlign || "start").toLowerCase();
  const rtl = String(style.direction || "ltr").toLowerCase() === "rtl";
  if (raw === "center") return "center";
  if (raw === "right") return "right";
  if (raw === "left") return "left";
  if (raw === "justify") return "justify";
  if (raw === "end") return rtl ? "left" : "right";
  return rtl ? "right" : "left";
}
function verticalAlignOf(style) {
  const raw = String(style.verticalAlign || "baseline").toLowerCase();
  if (raw === "top" || raw === "bottom" || raw === "middle") return raw;
  return "baseline";
}
function flowChildren(node) {
  const out = [];
  for (const child of node._children || []) {
    if (!child) continue;
    if (child.nodeType === 3) {
      if (String(child._text || "") !== "") out.push(child);
      continue;
    }
    if (!child.visible) continue;
    const position = String(layoutStyleOf(child).position || "static");
    if (position === "absolute" || position === "fixed") continue;
    out.push(child);
  }
  return out;
}
function blockSegments(flow) {
  const segments = [];
  let run = null;
  for (const child of flow) {
    if (isInlineLevel(child)) {
      if (!run) {
        run = { type: "inline", _children: [] };
        segments.push(run);
      }
      run._children.push(child);
      continue;
    }
    run = null;
    segments.push({ type: "block", node: child });
  }
  return segments.filter((segment) => segment.type !== "inline" || segment._children.some((child) => child.nodeType !== 3 || String(child._text || "").trim()));
}
function inlineChildrenOf(node) {
  return flowChildren(node).filter((child) => isInlineLevel(child));
}
function inlineBaselineOf(node, contentWidth) {
  const children = inlineChildrenOf(node);
  if (!children.length) return null;
  const metrics = inlineRunMetrics(node, children, resolvedTextStyle(node), Math.max(0, contentWidth));
  return metrics.lastBaseline;
}
function makeAtomicItem(node, chain, availableWidth, availableHeight, content = null) {
  const style = layoutStyleOf(node);
  const margin = boxOf(style, "margin", availableWidth);
  const size = measureNode(node, availableWidth, void 0, availableHeight);
  const border = borderOf(style, size.width);
  const padding = boxOf(style, "padding", size.width);
  const contentWidth = Math.max(0, size.width - border.left - border.right - padding.left - padding.right);
  const frameHeight = border.top + border.bottom + padding.top + padding.bottom;
  const autoHeight = content != null && lengthAgainst(style.height, availableHeight) == null;
  const height = autoHeight ? content.area + frameHeight : size.height;
  const baseline = content != null ? content.ascent : inlineBaselineOf(node, contentWidth);
  const resolved = resolvedTextStyle(node);
  const offset = baseline != null ? baseline + border.top + padding.top : height;
  const framed = content != null;
  const ascent = margin.top + (framed ? content.ascent : offset);
  const descent = margin.bottom + Math.max(0, framed ? content.area - content.ascent : height - offset);
  return {
    kind: "atomic",
    node,
    chain,
    width: size.width + margin.left + margin.right,
    marginLeft: margin.left,
    marginRight: margin.right,
    marginTop: margin.top,
    marginBottom: margin.bottom,
    height,
    // Where the box is *placed* still counts its frame; only the line-box
    // contribution skips it.
    baseline: offset,
    ascent,
    descent,
    align: verticalAlignOf(style),
    xHeight: (Number(resolved.fontSize) || 16) * 0.5
  };
}
function pushTextItems(textNode, items, chain, styleOverride) {
  const raw = String(textNode._text || "");
  if (!raw) return;
  const style = styleOverride || resolvedTextStyle(textNode);
  const context = textContext();
  const spaceBox = runBox(style);
  if (/^(pre|pre-wrap|pre-line|break-spaces)$/i.test(String(style.whiteSpace || "").trim())) {
    const box = runBox(style);
    const explicit = lineHeightPx(style);
    const strut = explicit == null ? runStrut(style, raw) : box;
    let ascent = explicit == null ? strut.ascent : box.ascent;
    let descent = explicit == null ? strut.descent : box.descent;
    if (explicit != null) {
      const half = (explicit - box.height) / 2;
      ascent += half;
      descent += half;
    }
    raw.split("\n").forEach((lineText, index) => {
      if (index > 0) items.push({ kind: "break", node: textNode, chain, width: 0 });
      if (!lineText) return;
      items.push({
        kind: "word",
        node: textNode,
        chain,
        style,
        text: lineText,
        width: measureTextCached(context, lineText, style, 0),
        ascent,
        descent,
        contentAscent: box.ascent,
        contentHeight: box.height
      });
    });
    return;
  }
  for (const token of splitWords(collapseWhiteSpace(raw))) {
    if (token === " ") {
      items.push({
        kind: "space",
        node: textNode,
        chain,
        style,
        text: " ",
        width: measureTextCached(context, " ", style, 0),
        contentAscent: spaceBox.ascent,
        contentHeight: spaceBox.height
      });
      continue;
    }
    const box = runBox(style);
    const explicit = lineHeightPx(style);
    const strut = explicit == null ? runStrut(style, token) : box;
    let ascent = explicit == null ? strut.ascent : box.ascent;
    let descent = explicit == null ? strut.descent : box.descent;
    if (explicit != null) {
      const half = (explicit - box.height) / 2;
      ascent += half;
      descent += half;
    }
    items.push({
      kind: "word",
      node: textNode,
      chain,
      style,
      text: token,
      width: measureTextCached(context, token, style, 0),
      ascent,
      descent,
      contentAscent: box.ascent,
      contentHeight: box.height
    });
  }
}
function inlineContentMetrics(node, availableWidth, availableHeight) {
  const inner = [];
  buildInlineItems(
    node._children || [],
    inner,
    [],
    availableWidth,
    String(node._text || ""),
    resolvedTextStyle(node),
    availableHeight
  );
  let area = 0;
  let ascent = 0;
  for (const item of inner) {
    if (item.kind === "break") continue;
    const boxHeight = item.kind === "atomic" ? item.height : item.contentHeight || 0;
    if (boxHeight > area) {
      area = boxHeight;
      ascent = item.kind === "atomic" ? item.height : item.contentAscent || 0;
    }
  }
  return { area, ascent };
}
function buildInlineItems(children, items, chain, availableWidth, ownText, ownStyle, availableHeight) {
  if (ownText) pushTextItems({ _text: ownText }, items, chain, ownStyle);
  for (const child of children) {
    if (!child) continue;
    if (child.nodeType === 3) {
      pushTextItems(child, items, chain);
      continue;
    }
    if (!child.visible) continue;
    if (isForcedBreak(child)) {
      items.push({ kind: "break", node: child, chain, width: 0 });
      continue;
    }
    const kind = displayKind(child);
    const childStyle = layoutStyleOf(child);
    if (kind === "inline") {
      const border = borderOf(childStyle, 0);
      const padding = boxOf(childStyle, "padding", 0);
      const framed = border.top || border.right || border.bottom || border.left || padding.top || padding.right || padding.bottom || padding.left;
      if (framed) {
        items.push(makeAtomicItem(
          child,
          chain,
          availableWidth,
          availableHeight,
          inlineContentMetrics(child, availableWidth, availableHeight)
        ));
        continue;
      }
      const margin = boxOf(childStyle, "margin", availableWidth);
      const edge = (width) => {
        if (!(width > 0.01)) return;
        items.push({ kind: "space", node: child, chain, text: "", width, contentAscent: 0, contentHeight: 0 });
      };
      edge(margin.left);
      buildInlineItems(
        child._children || [],
        items,
        chain.concat([child]),
        availableWidth,
        String(child._text || ""),
        resolvedTextStyle(child),
        availableHeight
      );
      edge(margin.right);
      continue;
    }
    if (kind === "inline-block" || kind === "inline-flex" || kind === "inline-grid") {
      items.push(makeAtomicItem(child, chain, availableWidth, availableHeight));
    }
  }
}
function firstLineIndent(style, referenceWidth) {
  const raw = style && style.textIndent;
  if (raw == null || raw === "" || raw === "0") return 0;
  const resolved = withElementEm(style, () => resolveLength(String(raw), referenceWidth));
  return Number.isFinite(resolved) ? resolved : 0;
}
function buildInlineLines(container, children, style, availableWidth, availableHeight, firstIndent = 0) {
  const items = [];
  buildInlineItems(
    children,
    items,
    [],
    availableWidth,
    String(container && container._text || ""),
    container ? resolvedTextStyle(container) : null,
    availableHeight
  );
  const nowrap = /^(nowrap|pre)$/i.test(String(style.whiteSpace || "normal").trim());
  const lines = [];
  let current = [];
  let used = 0;
  let pending = 0;
  let hasSpace = false;
  let lineLimit = Math.max(0, availableWidth - firstIndent);
  const flush = (forced) => {
    if (!current.length && !forced) return;
    lines.push({ items: current, width: used, forced: !!forced });
    current = [];
    used = 0;
    pending = 0;
    hasSpace = false;
    lineLimit = availableWidth;
  };
  for (const item of items) {
    if (item.kind === "break") {
      flush(current.length ? false : true);
      continue;
    }
    if (item.kind === "space") {
      if (!current.length) continue;
      current.push(item);
      pending = item.width;
      hasSpace = true;
      continue;
    }
    if (current.length && !nowrap && used + pending + item.width > lineLimit + 0.01) {
      while (current.length && current[current.length - 1].kind === "space") current.pop();
      flush(false);
    }
    if (hasSpace) {
      used += pending;
      pending = 0;
      hasSpace = false;
    }
    current.push(item);
    used += item.width;
  }
  flush(false);
  return lines;
}
function applyLineClamp(lines, container) {
  const clamp2 = lineClampOf(container ? layoutStyleOf(container) : null);
  if (clamp2 > 0 && lines.length > clamp2) lines.length = clamp2;
  return lines;
}
function lineClampOf(style) {
  const raw = style && (style.WebkitLineClamp != null ? style.WebkitLineClamp : style.lineClamp);
  const value = Number(String(raw == null ? "" : raw).trim());
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
function lineXHeight(strut) {
  const value = Number(strut && strut.xHeight);
  return Number.isFinite(value) && value > 0 ? value : (Number(strut && strut.ascent) || 0) * 0.5;
}
function lineMetrics(line, strut) {
  let ascent = strut.ascent;
  let descent = strut.descent;
  for (const item of line.items) {
    if (item.kind === "space") continue;
    if (item.align === "top") {
      descent = Math.max(descent, item.height - ascent);
      continue;
    }
    if (item.align === "bottom") {
      ascent = Math.max(ascent, item.height - descent);
      continue;
    }
    if (item.align === "middle") {
      const half = lineXHeight(strut) / 2;
      ascent = Math.max(ascent, half + item.height / 2);
      descent = Math.max(descent, item.height / 2 - half);
      continue;
    }
    ascent = Math.max(ascent, item.ascent);
    descent = Math.max(descent, item.descent);
  }
  const floored = Math.floor(ascent);
  const drop = ascent - floored;
  return { ascent: floored, descent: descent + drop, height: ascent + descent };
}
function unionRects(rects) {
  if (!rects.length) return { x: 0, y: 0, w: 0, h: 0 };
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const rect of rects) {
    x0 = Math.min(x0, rect.x);
    y0 = Math.min(y0, rect.y);
    x1 = Math.max(x1, rect.x + rect.w);
    y1 = Math.max(y1, rect.y + rect.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
function inlineRunMetrics(container, children, style, availableWidth, availableHeight) {
  const lines = applyLineClamp(
    buildInlineLines(container, children, style, availableWidth, availableHeight),
    container
  );
  const strut = strutOf(style);
  let height = 0;
  let lastBaseline = null;
  for (const line of lines) {
    if (!line.items.length) {
      if (line.forced) {
        height += strut.height;
        lastBaseline = height - strut.descent;
      }
      continue;
    }
    const metrics = lineMetrics(line, strut);
    height += metrics.height;
    lastBaseline = height - metrics.descent;
  }
  return { height, lastBaseline, lines };
}
function inlineRunMaxWidth(container, children, style, limit, availableHeight) {
  const items = [];
  buildInlineItems(
    children,
    items,
    [],
    limit,
    String(container && container._text || ""),
    container ? resolvedTextStyle(container) : null,
    availableHeight
  );
  let width = 0;
  let minWidth = 0;
  for (const item of items) {
    if (item.kind === "break") continue;
    if (item.kind === "word") minWidth = Math.max(minWidth, item.width);
    width += item.width;
  }
  const first = items.find((item) => item.kind !== "break");
  const last = [...items].reverse().find((item) => item.kind !== "break");
  if (first && first.kind === "space") width -= first.width;
  if (last && last.kind === "space") width -= last.width;
  return { width: Math.max(0, width), minWidth };
}
function layoutInlineRun(container, style, inner, children, context, originX, originY) {
  const textStyle = resolvedTextStyle(container);
  const indent = firstLineIndent(layoutStyleOf(container), inner.w);
  const built = buildInlineLines(container, children, textStyle, inner.w, inner.h, indent);
  const clamp2 = lineClampOf(layoutStyleOf(container));
  const clamped = clamp2 > 0 && built.length > clamp2;
  const lines = clamped ? built.slice(0, clamp2) : built;
  const strut = strutOf(textStyle);
  const align = textAlignOf(textStyle);
  const textParts = /* @__PURE__ */ new Map();
  const elementFragments = /* @__PURE__ */ new Map();
  const lineBaselines = /* @__PURE__ */ new Map();
  let cursorY = originY;
  for (const [lineIndex, line] of lines.entries()) {
    if (!line.items.length) {
      if (line.forced) cursorY += strut.height;
      continue;
    }
    const metrics = lineMetrics(line, strut);
    const lineIndent = lineIndex === 0 ? indent : 0;
    const free = inner.w - line.width - lineIndent;
    let offset = 0;
    if (align === "center") offset = free / 2;
    else if (align === "right") offset = free;
    const baseline = cursorY + metrics.ascent;
    lineBaselines.set(lineIndex, baseline);
    let x = originX + offset + lineIndent;
    const lineElements = /* @__PURE__ */ new Map();
    const middleArea = /* @__PURE__ */ new Map();
    for (const item of line.items) {
      if (item.kind === "atomic") continue;
      for (const element of item.chain) {
        if (verticalAlignOf(layoutStyleOf(element)) !== "middle") continue;
        middleArea.set(element, Math.max(middleArea.get(element) || 0, Number(item.contentHeight) || 0));
      }
    }
    const middleY = (chain) => {
      let shifted = null;
      for (const element of chain) {
        const area = middleArea.get(element);
        if (area == null) continue;
        shifted = baseline - lineXHeight(strut) / 2 - area / 2;
      }
      return shifted;
    };
    for (const item of line.items) {
      if (item.kind === "space") {
        item.x = x;
        item.y = baseline - item.contentAscent;
        const spaceMiddle = middleY(item.chain);
        if (spaceMiddle != null) item.y = spaceMiddle;
        x += item.width;
        continue;
      }
      if (item.kind === "atomic") {
        const boxWidth = Math.max(0, item.width - item.marginLeft - item.marginRight);
        let y;
        if (item.align === "top") y = cursorY;
        else if (item.align === "bottom") y = cursorY + metrics.height - item.height - (item.marginBottom || 0);
        else if (item.align === "middle") y = baseline - lineXHeight(strut) / 2 - item.height / 2;
        else y = baseline - item.baseline;
        arrange(item.node, x + item.marginLeft, y, boxWidth, item.height, context);
        item.x = x + item.marginLeft;
        item.y = y;
        x += item.width;
        const rect = { x: item.x, y: item.y, w: boxWidth, h: item.height };
        for (const element of item.chain) {
          const list = lineElements.get(element) || [];
          list.push(rect);
          lineElements.set(element, list);
        }
        continue;
      }
      item.x = x;
      item.y = baseline - item.contentAscent;
      const itemMiddle = middleY(item.chain);
      if (itemMiddle != null) item.y = itemMiddle;
      x += item.width;
    }
    for (const item of line.items) {
      if (item.kind === "break") continue;
      const rect = {
        x: item.x,
        y: item.y,
        w: item.width,
        h: item.kind === "atomic" ? item.height : item.contentHeight
      };
      if (item.kind === "word" || item.kind === "space") {
        const list = textParts.get(item.node) || [];
        list.push({ rect, text: item.text, line: lineIndex });
        textParts.set(item.node, list);
      }
      for (const element of item.chain) {
        const list = lineElements.get(element) || [];
        list.push(rect);
        lineElements.set(element, list);
      }
    }
    for (const [element, rects] of lineElements) {
      const list = elementFragments.get(element) || [];
      list.push(unionRects(rects));
      elementFragments.set(element, list);
    }
    cursorY += metrics.height;
  }
  for (const [node, parts] of textParts) {
    const fragments = [];
    let group = null;
    const flush = () => {
      if (!group) return;
      fragments.push({ ...unionRects(group.rects), text: group.text, line: group.line, baseline: lineBaselines.get(group.line) ?? null });
      group = null;
    };
    for (const part of parts) {
      if (!group || group.line !== part.line) {
        flush();
        group = { line: part.line, rects: [], text: "" };
      }
      group.rects.push(part.rect);
      group.text += part.text;
    }
    flush();
    node._fragments = fragments;
    node.layout = unionRects(fragments);
  }
  if (clamped) {
    let tail = null;
    for (const node of textParts.keys()) {
      const fragments = node._fragments || [];
      const last = fragments[fragments.length - 1];
      if (!last || last.line !== clamp2 - 1) continue;
      if (!tail || last.x >= tail.x) tail = last;
    }
    if (tail) tail.text += "\u2026";
  }
  for (const [node, fragments] of elementFragments) {
    node._fragments = fragments;
    node.layout = unionRects(fragments);
    const style2 = layoutStyleOf(node);
    node._clip = style2.overflow === "hidden" || style2.overflow === "clip";
  }
  return cursorY - originY;
}
function distribute(justify, free, count) {
  if (count <= 0 || free === 0) return { before: 0, between: 0 };
  if (justify === "center") return { before: free / 2, between: 0 };
  if (justify === "flex-end" || justify === "end") return { before: free, between: 0 };
  if (justify === "space-between") return { before: 0, between: count > 1 ? free / (count - 1) : 0 };
  if (justify === "space-around") return { before: free / (count * 2), between: free / count };
  return { before: 0, between: 0 };
}
function mirrorAlignment(align) {
  if (align === "flex-start" || align === "start") return "flex-end";
  if (align === "flex-end" || align === "end") return "flex-start";
  return align;
}
function placeAbsolute(node, containing, context = {}) {
  const style = layoutStyleOf(node);
  const margins = boxOf(style, "margin", containing.w);
  const insets = insetOf(style, containing.w, containing.h);
  const frame = frameOf(style, containing.w);
  const declaredWidth = declaredBorderBox(style, "w", style.width, containing.w, frame);
  const declaredHeight = declaredBorderBox(style, "h", style.height, containing.h, frame);
  const replaced = intrinsicOf(node);
  let width = declaredWidth ?? 0;
  let height = declaredHeight ?? 0;
  const measuredAbsolute = () => measureNode(node, containing.w, void 0, containing.h);
  const stretchedWidth = insets.left != null && insets.right != null;
  const stretchedHeight = insets.top != null && insets.bottom != null;
  if (declaredWidth == null) {
    width = replaced || !stretchedWidth ? measuredAbsolute().width : containing.w - (insets.left ?? 0) - (insets.right ?? 0) - margins.left - margins.right;
  }
  if (declaredHeight == null) {
    height = replaced || !stretchedHeight ? measuredAbsolute().height : containing.h - (insets.top ?? 0) - (insets.bottom ?? 0) - margins.top - margins.bottom;
  }
  const size = resolveSize(style, width, height, containing.w, containing.h);
  let x;
  if (insets.left != null) x = containing.x + insets.left + margins.left;
  else if (insets.right != null) x = containing.x + containing.w - size.w - insets.right - margins.right;
  else x = containing.x + margins.left;
  let y;
  if (insets.top != null) y = containing.y + insets.top + margins.top;
  else if (insets.bottom != null) y = containing.y + containing.h - size.h - insets.bottom - margins.bottom;
  else y = containing.y + margins.top;
  arrange(node, x, y, size.w, size.h, {
    containing,
    ref: { w: containing.w, h: containing.h },
    isRoot: false,
    availableWidth: size.w || containing.w,
    fixedContaining: context.fixedContaining ?? null,
    viewport: context.viewport ?? { x: 0, y: 0, w: containing.w, h: containing.h }
  });
}
function arrange(node, x, y, width, height, context) {
  const style = layoutStyleOf(node);
  const ref = context.ref;
  const knownWidth = width == null ? null : Math.max(0, width);
  const knownHeight = height == null ? null : Math.max(0, height);
  let size;
  if (knownWidth == null || knownHeight == null) {
    const measured = measureNode(
      node,
      knownWidth == null ? context.availableWidth ?? 0 : knownWidth,
      knownWidth ?? void 0,
      ref.h
    );
    size = resolveSize(
      style,
      knownWidth == null ? measured.width : knownWidth,
      knownHeight == null ? measured.height : knownHeight,
      ref.w,
      ref.h
    );
  } else {
    size = resolveSize(style, knownWidth, knownHeight, ref.w, ref.h);
  }
  node.layout = { x, y, w: size.w, h: size.h };
  node._clip = style.overflow === "hidden" || style.overflow === "clip";
  const padding = boxOf(style, "padding", size.w);
  const border = borderOf(style, size.w);
  node._frame = {
    paddingTop: padding.top,
    paddingRight: padding.right,
    paddingBottom: padding.bottom,
    paddingLeft: padding.left,
    borderTop: border.top,
    borderRight: border.right,
    borderBottom: border.bottom,
    borderLeft: border.left
  };
  if (node.nodeType === 3) {
    const parent = node.parentElement;
    const holder = {
      nodeType: 1,
      tagName: "SPAN",
      style: {},
      _computed: parent ? layoutStyleOf(parent) : {},
      parentElement: parent,
      _children: [node],
      _text: "",
      visible: true,
      // `declaresProperty` resolves the cascade to answer whether this box owns
      // an inherited relative length, and the selector matcher reads these.
      _classes: /* @__PURE__ */ new Set(),
      id: "",
      className: "",
      attributes: {}
    };
    const box = {
      x: x + border.left + padding.left,
      y: y + border.top + padding.top,
      w: Math.max(0, size.w - border.left - border.right - padding.left - padding.right),
      h: Math.max(0, size.h - border.top - border.bottom - padding.top - padding.bottom)
    };
    layoutInlineRun(holder, null, box, [node], context, box.x, box.y);
    return;
  }
  if (!node.visible) return;
  if (!node._children || !node._children.length) return;
  const inner = {
    x: x + border.left + padding.left,
    y: y + border.top + padding.top,
    w: Math.max(0, size.w - border.left - border.right - padding.left - padding.right),
    h: Math.max(0, size.h - border.top - border.bottom - padding.top - padding.bottom)
  };
  const position = String(style.position || "static");
  const paddingBox = {
    x: x + border.left,
    y: y + border.top,
    w: Math.max(0, size.w - border.left - border.right),
    h: Math.max(0, size.h - border.top - border.bottom)
  };
  const containing = context.isRoot || POSITIONED.has(position) ? paddingBox : context.containing;
  const childFixedContaining = hasTransformContainingBlock(style) ? paddingBox : context.fixedContaining ?? null;
  const viewport = context.viewport || {
    x: 0,
    y: 0,
    w: Math.max(0, Number(context.ref && context.ref.w) || 0),
    h: Math.max(0, Number(context.ref && context.ref.h) || 0)
  };
  const flow = [];
  for (const child of node._children) {
    if (child.nodeType === 3) {
      if (String(child._text || "") !== "") flow.push(child);
      continue;
    }
    if (!child.visible) continue;
    const childPosition = String(layoutStyleOf(child).position || "static");
    if (childPosition === "fixed") {
      placeAbsolute(child, childFixedContaining || viewport, {
        fixedContaining: childFixedContaining,
        viewport
      });
    } else if (childPosition === "absolute") {
      placeAbsolute(child, containing, {
        fixedContaining: childFixedContaining,
        viewport
      });
    } else flow.push(child);
  }
  if (!flow.length) return;
  const childContext = {
    containing,
    ref: { w: inner.w, h: inner.h },
    isRoot: false,
    containerIsRoot: context.isRoot === true,
    availableWidth: inner.w,
    fixedContaining: childFixedContaining,
    viewport
  };
  const display = outerDisplay(node);
  if (display === "grid") layoutGrid(node, style, inner, flow, childContext);
  else if (display === "flex") layoutFlex(node, style, inner, flow, childContext);
  else if (display === "table") layoutTable(node, style, inner, flow, childContext);
  else layoutBlock(node, style, inner, flow, childContext);
}
function layoutBlock(node, style, inner, flow, context) {
  const gap = num(gapPair(style).row, inner.h, 0);
  const through = marginsCollapseThrough(node, style);
  let cursor = inner.y;
  let seen = 0;
  let seenBlock = false;
  let floatLeft = 0;
  let floatRight = 0;
  let floatTop = inner.y;
  let floatBottom = null;
  let previousBottom = null;
  for (const segment of blockSegments(flow)) {
    if (segment.type === "inline") {
      const height2 = layoutInlineRun(node, style, inner, segment._children, context, inner.x, cursor);
      cursor += height2 + (seen ? gap : 0);
      seen++;
      previousBottom = 0;
      continue;
    }
    const child = segment.node;
    const childStyle = layoutStyleOf(child);
    const margin = boxOf(childStyle, "margin", inner.w);
    const auto = autoSides(childStyle, "margin");
    const frame = frameOf(childStyle, inner.w);
    const declaredWidth = declaredBorderBox(childStyle, "w", childStyle.width, inner.w, frame);
    const replaced = intrinsicOf(child);
    const width = declaredWidth != null ? declaredWidth : replaced || shrinkToFitBlock(child) ? measureNode(child, inner.w, void 0, inner.h).width : Math.max(0, inner.w - margin.left - margin.right);
    const measured = measureNode(child, width, width, inner.h);
    const usedWidth = measured.width;
    const atWidth = usedWidth !== width ? measureNode(child, usedWidth, usedWidth, inner.h) : measured;
    const declaredHeight = declaredBorderBox(childStyle, "h", childStyle.height, inner.h, frame);
    const height = declaredHeight != null ? declaredHeight : atWidth.height;
    let offsetX = inner.x + margin.left;
    if (auto.left || auto.right) {
      const free = Math.max(0, inner.w - usedWidth - margin.left - margin.right);
      if (auto.left && auto.right) offsetX += free / 2;
      else if (auto.left) offsetX += free;
    }
    const floatSide = String(childStyle.float || "none").trim().toLowerCase();
    if (floatSide === "left" || floatSide === "right") {
      const y = floatBottom == null ? cursor : floatTop;
      const x = floatSide === "left" ? inner.x + floatLeft + margin.left : inner.x + inner.w - floatRight - margin.right - usedWidth;
      arrange(child, x, y, usedWidth, height, context);
      if (floatSide === "left") floatLeft += usedWidth + margin.left + margin.right;
      else floatRight += usedWidth + margin.left + margin.right;
      floatTop = floatBottom == null ? y : Math.min(floatTop, y);
      floatBottom = floatBottom == null ? y + height : Math.max(floatBottom, y + height);
      continue;
    }
    const clearSide = String(childStyle.clear || "none").trim().toLowerCase();
    if (clearSide !== "none" && floatBottom != null) {
      cursor = Math.max(cursor, floatBottom);
      floatLeft = 0;
      floatRight = 0;
      floatTop = cursor;
      floatBottom = null;
    }
    const collapsed = collapsedMargins(child, inner.w);
    const escapeTop = through && !seenBlock && !context.containerIsRoot;
    const top = escapeTop ? 0 : collapsed.top;
    const collapsing = previousBottom != null && gap === 0;
    const gapBefore = collapsing ? Math.max(previousBottom, top) : (previousBottom ?? 0) + top;
    arrange(child, offsetX, cursor + gapBefore + (seen ? gap : 0), usedWidth, height, context);
    cursor += gapBefore + height;
    previousBottom = collapsed.bottom;
    seen++;
    seenBlock = true;
  }
}
function tableRows(node, flow) {
  const source = flow || (node._children || []);
  const rows = [];
  for (const child of source) {
    if (child.nodeType === 3) continue;
    if (!child.visible) continue;
    const kind = displayKind(child);
    if (kind === "table-row") {
      rows.push({ node: child, cells: tableCells(child) });
      continue;
    }
    if (kind === "table-row-group") {
      for (const inner of tableRows(child, null)) rows.push(inner);
      continue;
    }
    rows.push({ node: null, cells: [{ node: child, anonymous: kind !== "table-cell" }] });
  }
  return rows;
}
function tableCells(rowNode) {
  const cells = [];
  for (const child of rowNode._children || []) {
    if (child.nodeType === 3) continue;
    if (!child.visible) continue;
    cells.push({ node: child, anonymous: displayKind(child) !== "table-cell" });
  }
  return cells;
}
function tableCellFloor(cellNode, reference) {
  const style = layoutStyleOf(cellNode);
  const padding = boxOf(style, "padding", reference);
  const border = borderOf(style, reference);
  let inner = 0;
  for (const child of cellNode._children || []) {
    if (child.nodeType !== 1 || !child.visible) continue;
    if (isInlineLevel(child)) continue;
    const margin = itemMargin(child, 0);
    const size = measureNode(child, 0);
    inner = Math.max(inner, Math.min(size.width, size.minWidth) + margin.left + margin.right);
  }
  return padding.left + padding.right + border.left + border.right + inner;
}
function tableColumnWidths(rows, limit) {
  const count = rows.reduce((max, row) => Math.max(max, row.cells.length), 0);
  const widths = new Array(count).fill(0);
  const mins = new Array(count).fill(0);
  for (const row of rows) {
    row.cells.forEach((cell, index) => {
      const bound = limit > 0 ? limit : 0;
      const size = measureNode(cell.node, bound);
      widths[index] = Math.max(widths[index], size.width);
      mins[index] = Math.max(mins[index], tableCellFloor(cell.node, bound));
    });
  }
  return { widths, mins };
}
function tableFittedWidths(widths, contentWidth, mins) {
  const sum = widths.reduce((total, value) => total + value, 0);
  if (!(contentWidth > 0) || sum <= 0) return widths;
  if (Math.abs(sum - contentWidth) < 0.01) return widths;
  const scale = contentWidth / sum;
  if (scale < 1 && mins) return widths.map((value, index) => Math.max(mins[index] || 0, value * scale));
  return widths.map((value) => value * scale);
}
function tableCellWidth(cell, columnWidth) {
  if (!cell.anonymous) return columnWidth;
  return Math.min(columnWidth, measureNode(cell.node, columnWidth).width);
}
function tableRowHeight(row, widths) {
  let height = 0;
  for (let index = 0; index < row.cells.length; index++) {
    const cell = row.cells[index];
    const width = tableCellWidth(cell, widths[index] == null ? 0 : widths[index]);
    const size = measureNode(cell.node, width, width);
    height = Math.max(height, size.height);
  }
  return height;
}
function tableContentHeight(rows, widths) {
  let height = 0;
  for (const row of rows) height += tableRowHeight(row, widths);
  return height;
}
function tablePlan(node, flow, contentWidth, limit) {
  const rows = tableRows(node, flow);
  const measured = tableColumnWidths(rows, limit == null ? contentWidth : limit);
  return {
    rows,
    widths: tableFittedWidths(measured.widths, contentWidth, measured.mins),
    maxWidths: measured.widths,
    minWidths: measured.mins
  };
}
function tableCellAscender(cell, columnWidth) {
  const width = tableCellWidth(cell, columnWidth);
  const style = layoutStyleOf(cell.node);
  const padding = boxOf(style, "padding", width);
  const border = borderOf(style, width);
  const size = measureNode(cell.node, width, width);
  const content = Math.max(0, size.height - padding.top - padding.bottom - border.top - border.bottom);
  return border.top + padding.top + content;
}
function shiftSubtree(node, dy) {
  if (!(Math.abs(dy) > 1e-3)) return;
  for (const child of node._children || []) {
    if (child.layout) child.layout.y += dy;
    if (Array.isArray(child._fragments)) {
      for (const fragment of child._fragments) fragment.y += dy;
    }
    shiftSubtree(child, dy);
  }
}
function tableCellOffset(cell, columnWidth, rowHeight, baseline) {
  const width = tableCellWidth(cell, columnWidth);
  const style = layoutStyleOf(cell.node);
  const align = String(style.verticalAlign || "baseline");
  const size = measureNode(cell.node, width, width);
  if (align === "top" || align === "text-top") return 0;
  if (align === "middle" || align === "center") return Math.max(0, (rowHeight - size.height) / 2);
  if (align === "bottom" || align === "text-bottom") return Math.max(0, rowHeight - size.height);
  return Math.max(0, baseline - tableCellAscender(cell, columnWidth));
}
function layoutTable(node, style, inner, flow, context) {
  const plan = tablePlan(node, flow, inner.w, inner.w);
  const total = plan.widths.reduce((sum, value) => sum + value, 0);
  let cursor = inner.y;
  for (const row of plan.rows) {
    const height = tableRowHeight(row, plan.widths);
    let baseline = 0;
    row.cells.forEach((cell, index) => {
      const columnWidth = index < plan.widths.length ? plan.widths[index] : 0;
      baseline = Math.max(baseline, tableCellAscender(cell, columnWidth));
    });
    if (row.node) arrange(row.node, inner.x, cursor, total, height, context);
    let x = inner.x;
    row.cells.forEach((cell, index) => {
      const columnWidth = index < plan.widths.length ? plan.widths[index] : 0;
      arrange(cell.node, x, cursor, tableCellWidth(cell, columnWidth), height, context);
      shiftSubtree(cell.node, tableCellOffset(cell, columnWidth, height, baseline));
      x += columnWidth;
    });
    cursor += height;
  }
}
function layoutFlex(node, style, inner, flow, context) {
  const direction = String(style.flexDirection || "row");
  const column = direction === "column" || direction === "column-reverse";
  const wrap2 = style.flexWrap === "wrap" ? "wrap" : style.flexWrap === "wrap-reverse" ? "wrap-reverse" : "nowrap";
  const mainSize = column ? inner.h : inner.w;
  const crossSize = column ? inner.w : inner.h;
  const pair = gapPair(style);
  const gap = num(column ? pair.row : pair.column, mainSize, 0);
  const gapCross = num(column ? pair.column : pair.row, crossSize, 0);
  const items = [];
  for (const child of flow) {
    if (child.nodeType === 3 && !String(child._text || "").trim()) continue;
    const childStyle = layoutStyleOf(child);
    const margins = boxOf(childStyle, "margin", mainSize);
    const grow = Number(childStyle.flexGrow ?? (typeof childStyle.flex === "number" ? childStyle.flex : 0)) || 0;
    const shrink = childStyle.flexShrink != null ? Math.max(0, Number(childStyle.flexShrink) || 0) : 1;
    const frame = frameOf(childStyle, mainSize);
    const mainRaw = column ? flexBasisRaw(childStyle, "height") : flexBasisRaw(childStyle, "width");
    let main = declaredBorderBox(childStyle, column ? "h" : "w", mainRaw, mainSize, frame);
    if (main == null) {
      const intrinsic = column ? measureNode(child, crossSize, void 0, mainSize) : measureNode(child, mainSize, void 0, crossSize);
      main = column ? intrinsic.height : intrinsic.width;
    }
    const crossRaw = column ? childStyle.width : childStyle.height;
    let cross = declaredBorderBox(childStyle, column ? "w" : "h", crossRaw, crossSize, frame);
    main = clampDim(childStyle, column ? "h" : "w", Math.max(0, main), mainSize);
    if (cross != null) cross = clampDim(childStyle, column ? "w" : "h", Math.max(0, cross), crossSize);
    const auto = autoSides(childStyle, "margin");
    items.push({
      child,
      childStyle,
      margins,
      grow,
      shrink,
      main,
      cross,
      autoMainStart: column ? auto.top : auto.left,
      autoMainEnd: column ? auto.bottom : auto.right,
      autoCrossStart: column ? auto.left : auto.top,
      autoCrossEnd: column ? auto.right : auto.bottom,
      marginMain: column ? margins.top + margins.bottom : margins.left + margins.right,
      marginCross: column ? margins.left + margins.right : margins.top + margins.bottom,
      order: Number(childStyle.order ?? 0) || 0
    });
  }
  if (items.length > 1) {
    items.forEach((item, index) => {
      item._index = index;
    });
    items.sort((a, b) => a.order - b.order || a._index - b._index);
  }
  const intrinsicCross = (item) => {
    const size = column ? measureNode(item.child, crossSize, void 0, mainSize) : measureNode(item.child, item.main, item.main, crossSize);
    return column ? size.width : size.height;
  };
  const lines = [];
  if (wrap2 === "nowrap") {
    lines.push({ items, cross: crossSize, fixed: true });
  } else {
    let current = [];
    let used = 0;
    for (const item of items) {
      const outer = Math.max(0, item.main) + item.marginMain;
      if (current.length && used + gap + outer > mainSize + 1e-6) {
        lines.push({ items: current });
        current = [];
        used = 0;
      }
      used += (current.length ? gap : 0) + outer;
      current.push(item);
    }
    if (current.length) lines.push({ items: current });
    for (const line of lines) {
      let cross = 0;
      for (const item of line.items) {
        const value = item.cross == null ? intrinsicCross(item) : item.cross;
        cross = Math.max(cross, Math.max(0, value) + item.marginCross);
      }
      line.cross = cross;
    }
  }
  const mirrored = wrap2 === "wrap-reverse";
  const declaredAlign = String(style.alignContent || "stretch");
  const alignContent = mirrored ? mirrorAlignment(declaredAlign) : declaredAlign;
  const totalCross = lines.reduce((sum, line) => sum + line.cross, 0) + gapCross * Math.max(0, lines.length - 1);
  const rootIsIndefinite = context.containerIsRoot === true && node._viewportPinnedHeight === true;
  const freeCross = rootIsIndefinite ? 0 : crossSize - totalCross;
  let crossOffset = 0;
  let crossBetween = 0;
  let crossStretch = 0;
  if (freeCross > 0 && lines.length) {
    if (alignContent === "center") crossOffset = freeCross / 2;
    else if (alignContent === "flex-end" || alignContent === "end") crossOffset = freeCross;
    else if (alignContent === "space-between") crossBetween = lines.length > 1 ? freeCross / (lines.length - 1) : 0;
    else if (alignContent === "space-around") {
      crossOffset = freeCross / (2 * lines.length);
      crossBetween = freeCross / lines.length;
    } else if (alignContent === "space-evenly") {
      crossOffset = freeCross / (lines.length + 1);
      crossBetween = freeCross / (lines.length + 1);
    } else if (alignContent === "stretch") {
      crossStretch = freeCross / lines.length;
    }
  }
  const ordered = mirrored ? [...lines].reverse() : lines;
  const alignItems = String(style.alignItems || "stretch");
  const crossStart = column ? inner.x : inner.y;
  const justify = style.justifyContent;
  let lineCursor = crossStart + crossOffset;
  for (const line of ordered) {
    const lineCross = line.fixed ? line.cross : line.cross + crossStretch;
    let growSum = 0;
    let consumed = gap * Math.max(0, line.items.length - 1);
    for (const item of line.items) {
      growSum += item.grow;
      consumed += Math.max(0, item.main) + item.marginMain;
    }
    if (growSum > 0 && mainSize > consumed) {
      const free = mainSize - consumed;
      for (const item of line.items) {
        if (item.grow <= 0) continue;
        item.main = clampDim(item.childStyle, column ? "h" : "w", Math.max(0, item.main) + free * item.grow / growSum, mainSize);
      }
      consumed = gap * Math.max(0, line.items.length - 1);
      for (const item of line.items) consumed += Math.max(0, item.main) + item.marginMain;
    }
    if (consumed > mainSize) {
      let scaledSum = 0;
      for (const item of line.items) scaledSum += item.shrink * Math.max(0, item.main);
      if (scaledSum > 0) {
        const overflow = consumed - mainSize;
        for (const item of line.items) {
          const scaled = item.shrink * Math.max(0, item.main);
          if (scaled <= 0) continue;
          const floor = lengthAgainst(
            column ? item.childStyle.minHeight : item.childStyle.minWidth,
            column ? mainSize : mainSize
          ) ?? 0;
          const next = Math.max(floor, Math.max(0, item.main) - overflow * scaled / scaledSum);
          item.main = clampDim(item.childStyle, column ? "h" : "w", next, mainSize);
        }
        consumed = gap * Math.max(0, line.items.length - 1);
        for (const item of line.items) consumed += Math.max(0, item.main) + item.marginMain;
      }
    }
    let autoMainCount = 0;
    for (const item of line.items) {
      if (item.autoMainStart) autoMainCount++;
      if (item.autoMainEnd) autoMainCount++;
    }
    const freeMain = Math.max(0, mainSize - consumed);
    const autoMainShare = autoMainCount > 0 ? freeMain / autoMainCount : 0;
    const spacing = autoMainCount > 0 ? { before: 0, between: 0 } : distribute(justify, freeMain, line.items.length);
    let cursor = (column ? inner.y : inner.x) + spacing.before;
    for (const item of line.items) {
      const alignSelf = item.childStyle.alignSelf;
      const align = alignSelf && alignSelf !== "auto" ? String(alignSelf) : alignItems;
      const hasAutoCross = item.autoCrossStart || item.autoCrossEnd;
      let cross = item.cross;
      if (cross == null) {
        if (align === "stretch" && !hasAutoCross) cross = Math.max(0, lineCross - item.marginCross);
        else cross = intrinsicCross(item);
      }
      const crossBefore = item.autoCrossStart ? 0 : column ? item.margins.left : item.margins.top;
      const crossAfter = item.autoCrossEnd ? 0 : column ? item.margins.right : item.margins.bottom;
      const boxCross = cross + crossBefore + crossAfter;
      let offset = 0;
      if (hasAutoCross) {
        const free = Math.max(0, lineCross - boxCross);
        if (item.autoCrossStart && item.autoCrossEnd) offset = free / 2;
        else if (item.autoCrossEnd) offset = free;
      } else if (align === "center") offset = (lineCross - boxCross) / 2;
      else if (align === "flex-end" || align === "end") offset = lineCross - boxCross;
      const main = Math.max(0, item.main);
      const mainBefore = item.autoMainStart ? autoMainShare : column ? item.margins.top : item.margins.left;
      const mainAfter = item.autoMainEnd ? autoMainShare : column ? item.margins.bottom : item.margins.right;
      const crossPosition = lineCursor + offset;
      if (column) {
        arrange(item.child, crossPosition + crossBefore, cursor + mainBefore, cross, main, context);
      } else {
        arrange(item.child, cursor + mainBefore, crossPosition + crossBefore, main, cross, context);
      }
      cursor += mainBefore + main + mainAfter + gap + spacing.between;
    }
    lineCursor += lineCross + gapCross + crossBetween;
  }
}
function resolveItemsAlign(style, axis) {
  const place = style.placeItems != null ? String(style.placeItems).trim().split(/\s+/) : null;
  const direct = axis === "column" ? style.justifyItems : style.alignItems;
  if (direct != null) return String(direct);
  if (place && place.length) {
    if (place.length > 1) return String(axis === "column" ? place[1] : place[0]);
    return String(place[0]);
  }
  return "stretch";
}
function layoutGrid(node, style, inner, flow, context) {
  const columnTracks = parseTrackList(style.gridTemplateColumns) || [{ min: "auto", max: "auto" }];
  const rowTracks = parseTrackList(style.gridTemplateRows);
  const gap = gridGap(style, inner.w);
  const items = flow.filter((child) => child.nodeType !== 3 || String(child._text || "").trim()).map((child) => ({ node: child, text: null }));
  const placed = placeGridItems(items, columnTracks.length);
  const columns = solveGridColumns(columnTracks, placed, inner.w, gap.column);
  const justifyColumns = resolveItemsAlign(style, "column");
  const rows = solveGridRows(rowTracks, placed, columns, inner.w, gap.row, justifyColumns === "stretch" || justifyColumns === "normal");
  const totalRows = rows.reduce((sum, size) => sum + size, 0) + gap.row * Math.max(0, rows.length - 1);
  const alignContent = String(style.alignContent || "stretch");
  const freeRows = inner.h - totalRows;
  let rowOffset = 0;
  if (freeRows > 0 && rows.length) {
    const autoRows = [];
    for (let index = 0; index < rows.length; index++) {
      const track = rowTracks && rowTracks[index];
      if (!track || isAutoTrack(track)) autoRows.push(index);
    }
    if ((alignContent === "stretch" || alignContent === "normal") && autoRows.length) {
      const extra = freeRows / autoRows.length;
      for (const index of autoRows) rows[index] += extra;
    } else if (alignContent === "center") rowOffset = freeRows / 2;
    else if (alignContent === "flex-end" || alignContent === "end") rowOffset = freeRows;
  }
  const columnStart = [];
  let cursor = inner.x;
  for (let index = 0; index < columns.length; index++) {
    columnStart.push(cursor);
    cursor += columns[index] + gap.column;
  }
  const rowStart = [];
  cursor = inner.y + rowOffset;
  for (let index = 0; index < rows.length; index++) {
    rowStart.push(cursor);
    cursor += rows[index] + gap.row;
  }
  const justifyItems = resolveItemsAlign(style, "column");
  const alignItems = resolveItemsAlign(style, "row");
  for (const entry of placed) {
    const child = entry.item.node;
    const childStyle = layoutStyleOf(child);
    const areaX = columnStart[entry.column] ?? inner.x;
    const areaY = rowStart[entry.row] ?? inner.y;
    let areaWidth = 0;
    for (let c = entry.column; c < entry.column + entry.columnSpan; c++) areaWidth += columns[c] ?? 0;
    areaWidth += gap.column * Math.max(0, entry.columnSpan - 1);
    let areaHeight = 0;
    for (let r = entry.row; r < entry.row + entry.rowSpan; r++) areaHeight += rows[r] ?? 0;
    areaHeight += gap.row * Math.max(0, entry.rowSpan - 1);
    const margin = boxOf(childStyle, "margin", areaWidth);
    const frame = frameOf(childStyle, areaWidth);
    const declaredWidth = declaredBorderBox(childStyle, "w", childStyle.width, areaWidth, frame);
    const declaredHeight = declaredBorderBox(childStyle, "h", childStyle.height, areaHeight, frame);
    const justify = justifyItems === "normal" ? "stretch" : justifyItems;
    const align = alignItems === "normal" ? "stretch" : alignItems;
    const stretchedWidth = Math.max(0, areaWidth - margin.left - margin.right);
    const forcedWidth = declaredWidth ?? (justify === "stretch" ? stretchedWidth : void 0);
    const measured = declaredWidth != null && declaredHeight != null ? { width: declaredWidth, height: declaredHeight } : measureNode(child, areaWidth, forcedWidth, areaHeight);
    let width;
    let height;
    if (declaredWidth != null) width = declaredWidth;
    else if (justify === "stretch") width = stretchedWidth;
    else width = Math.min(measured.width, stretchedWidth);
    if (declaredHeight != null) height = declaredHeight;
    else if (align === "stretch") height = Math.max(0, areaHeight - margin.top - margin.bottom);
    else height = measured.height;
    let x = areaX + margin.left;
    if (justify !== "stretch") {
      const free = areaWidth - margin.left - margin.right - width;
      if (justify === "center") x = areaX + margin.left + free / 2;
      else if (justify === "flex-end" || justify === "end") x = areaX + margin.left + free;
    }
    let y = areaY + margin.top;
    if (align !== "stretch") {
      const free = areaHeight - margin.top - margin.bottom - height;
      if (align === "center") y = areaY + margin.top + free / 2;
      else if (align === "flex-end" || align === "end") y = areaY + margin.top + free;
    }
    arrange(child, x, y, width, height, context);
  }
}
function layoutTree(root, viewport) {
  const width = Math.max(0, Number(viewport && viewport.width) || 0);
  const height = Math.max(0, Number(viewport && viewport.height) || 0);
  const rootFont = resolveFontSize(root ? layoutStyleOf(root).fontSize : 16);
  setLengthContext({ vw: width, vh: height, rem: Number.isFinite(rootFont) && rootFont > 0 ? rootFont : 16 });
  measureCache2 = /* @__PURE__ */ new WeakMap();
  try {
    arrange(root, 0, 0, width, height, {
      containing: null,
      ref: { w: width, h: height },
      isRoot: true,
      availableWidth: width,
      fixedContaining: null,
      viewport: { x: 0, y: 0, w: width, h: height }
    });
  } finally {
    measureCache2 = null;
  }
  if (root.dirty) root.dirty.layout = false;
  return root;
}
function createJsBackend(options = {}) {
  let root = null;
  let index = null;
  const pending = [];
  function ensureIndex() {
    if (index) return index;
    index = /* @__PURE__ */ new Map();
    const visit = (node) => {
      if (node.id) index.set(String(node.id), node);
      for (const child of node._children || []) visit(child);
    };
    if (root) visit(root);
    return index;
  }
  function find(id) {
    if (id == null || id === "") return null;
    if (root && String(root.id) === String(id)) return root;
    return ensureIndex().get(String(id)) || null;
  }
  function flush() {
    if (!pending.length) return;
    for (const operation of pending.splice(0)) {
      if (operation.type === "update") {
        const node = find(operation.id);
        if (node && operation.patch) Object.assign(node.style, operation.patch);
      } else if (operation.type === "insert") {
        const parent = operation.parentId == null ? root : find(operation.parentId);
        if (parent && operation.node) parent.appendChild(operation.node);
        index = null;
      } else if (operation.type === "remove") {
        const node = find(operation.id);
        if (node && node.parentElement) node.parentElement.removeChild(node);
        index = null;
      }
    }
  }
  return {
    kind: "js",
    ready: true,
    init() {
      return Promise.resolve();
    },
    mount(node) {
      root = node || null;
      index = null;
    },
    update(id, patch) {
      pending.push({ type: "update", id, patch });
    },
    insert(parentId, node) {
      pending.push({ type: "insert", parentId, node });
    },
    remove(id) {
      pending.push({ type: "remove", id });
    },
    compute(viewport) {
      if (!root) return;
      flush();
      layoutTree(root, viewport);
    },
    rect(id) {
      const node = find(id);
      if (!node) return { x: 0, y: 0, width: 0, height: 0 };
      const { x, y, w, h } = node.layout;
      return { x, y, width: w, height: h };
    },
    dispose() {
      root = null;
      index = null;
      pending.length = 0;
    }
  };
}

// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/ui/events.js
function visualBoxOf(node) {
  const provider = visualRectOf;
  if (typeof provider === "function") {
    let rect;
    try {
      rect = provider(node);
    } catch {
      rect = null;
    }
    const box = Array.isArray(rect) ? { x: rect[0], y: rect[1], w: rect[2], h: rect[3] } : rect && {
      x: rect.x ?? rect.left,
      y: rect.y ?? rect.top,
      w: rect.w ?? rect.width,
      h: rect.h ?? rect.height
    };
    if (box && [box.x, box.y, box.w, box.h].every(Number.isFinite)) return box;
  }
  return node.layout;
}
function inBox(box, x, y) {
  if (!box) return false;
  const { x: nx, y: ny, w, h } = box;
  if (![nx, ny, w, h].every(Number.isFinite)) return false;
  return x >= nx && x <= nx + w && y >= ny && y <= ny + h;
}
function containsPoint(node, x, y) {
  if (inBox(visualBoxOf(node), x, y)) return true;
  const layout2 = node.layout;
  if (!layout2) return false;
  const scroll = typeof ancestorScrollOf === "function" ? ancestorScrollOf(node) : { x: 0, y: 0 };
  return inBox({ x: layout2.x - scroll.x, y: layout2.y - scroll.y, w: layout2.w, h: layout2.h }, x, y);
}
function stackingKey(node) {
  if (!node || node.nodeType === 3) return 0;
  const raw = layoutStyleOf(node).zIndex;
  const text = raw == null ? "" : String(raw).trim();
  if (text === "" || text === "auto") return 0;
  const numeric = Number(text);
  return Number.isFinite(numeric) ? numeric : 0;
}
function stackingPhase(node, z) {
  if (!node || node.nodeType !== 1) return 1;
  const position = String(layoutStyleOf(node).position || "static").trim().toLowerCase();
  if (position === "static") return 1;
  if (z < 0) return 0;
  if (z > 0) return 3;
  return 2;
}
function hitOrderChildren(children) {
  const entries = [];
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    const z = stackingKey(child);
    entries.push({ child, index, z, phase: stackingPhase(child, z) });
  }
  entries.sort((left, right) => left.phase - right.phase || left.z - right.z || left.index - right.index);
  return entries;
}
function hitTest(root, x, y) {
  const probe = globalThis.__typoraInputProbe || null;
  if (probe) probe.hitTestCalls = (probe.hitTestCalls || 0) + 1;
  return hitTestAt(root, x, y, probe);
}
function hitTestAt(root, x, y, probe) {
  if (probe) probe.nodesVisited = (probe.nodesVisited || 0) + 1;
  if (root.hidden) return null;
  const style = layoutStyleOf(root);
  const display = String(style.display || "").trim().toLowerCase();
  if (display === "none") return null;
  const visibility = String(style.visibility || "visible").trim().toLowerCase();
  if (visibility === "hidden") return null;
  const doc = root.ownerDocument;
  const documentRoot = !root.parentElement || doc && (doc.body === root || doc.documentElement === root);
  if (!documentRoot && !containsPoint(root, x, y)) return null;
  const ordered = hitOrderChildren(root._children || []);
  for (let index = ordered.length - 1; index >= 0; index--) {
    const hit = hitTestAt(ordered[index].child, x, y, probe);
    if (hit) return hit;
  }
  return String(style.pointerEvents || "").trim().toLowerCase() === "none" ? null : root;
}
function hasOwnEventHandler(node) {
  if (!node) return false;
  for (const key of Object.keys(node)) {
    if (key.length > 2 && key.startsWith("on") && typeof node[key] === "function") return true;
  }
  return false;
}
function nearestInteractive(node) {
  let current = node;
  while (current) {
    const tag = String(current.tagName || "").toLowerCase();
    const rawDisabled = current.attrs ? current.attrs.disabled : void 0;
    const disabled = rawDisabled != null && rawDisabled !== false && rawDisabled !== "false";
    const ariaDisabled = current.attrs && current.attrs["aria-disabled"] === "true";
    const interactive = !disabled && !ariaDisabled && (current.role === "button" || current.role === "list" || current.role === "scroll" || current._listeners?.size > 0 || current.attrs.interactive || hasOwnEventHandler(current) || tag === "button" || tag === "a" || current.attrs.role === "button");
    if (interactive) return current;
    current = current.parentElement;
  }
  return null;
}
function createInput(platform, getRoot, getCanvas) {
  const POINTER_ID = 1;
  let hovered = null;
  let pressed = null;
  let pressedClass = null;
  let startPoint = null;
  let lastPoint = null;
  const TOUCH_SCROLL_SLOP = 15;
  const FLING_MIN_VELOCITY = 0.15;
  const FLING_STOP_VELOCITY = 0.02;
  const FLING_FRICTION_PER_FRAME = 0.95;
  const SAMPLE_MAX_AGE = 100;
  let scrollGesture = null;
  let fling = null;
  const coarsePointer = Boolean(platform.getSystemInfoSync?.().pointerCoarse) || globalThis.__typoraForceCoarsePointer === true;
  const setPressed = (node) => {
    if (pressedClass === node) return;
    if (pressedClass) pressedClass.classList.remove("pressed");
    pressedClass = node;
    if (pressedClass) pressedClass.classList.add("pressed");
  };
  const toLocal = (event) => {
    const canvas = getCanvas();
    const rect = canvas?.getBoundingClientRect?.();
    const point = event.changedTouches?.[0] || event.touches?.[0] || { x: 0, y: 0 };
    return {
      x: point.x - (rect?.left || 0),
      y: point.y - (rect?.top || 0)
    };
  };
  const setHover = (node) => {
    if (hovered === node) return;
    if (hovered) hovered.classList.remove("hover");
    hovered = node;
    if (hovered) hovered.classList.add("hover");
  };
  const cancelFling = () => {
    if (!fling) return;
    if (fling.rafId != null && typeof platform.caf === "function") platform.caf(fling.rafId);
    fling = null;
  };
  const scrollAncestorsOf = (node) => {
    const chain = [];
    for (let current = node; current; current = current.parentElement) {
      if (isScrollContainer(layoutStyleOf(current))) chain.push(current);
    }
    return chain;
  };
  const scrollAxisOf = (node, axis) => {
    const viewport = axis === "y" ? node.clientHeight : node.clientWidth;
    const content = axis === "y" ? node.scrollHeight : node.scrollWidth;
    return Math.max(0, content - viewport);
  };
  const canScrollToward = (node, axis, fingerDelta) => {
    const max = scrollAxisOf(node, axis);
    if (max <= 0.01) return false;
    const current = axis === "y" ? node.scrollTop : node.scrollLeft;
    return fingerDelta < 0 ? current < max - 0.01 : current > 0.01;
  };
  const applyDragScroll = (gesture, point) => {
    const { axis, scroller } = gesture;
    const coord = axis === "y" ? point.y : point.x;
    const last = axis === "y" ? gesture.lastY : gesture.lastX;
    let delta = coord - last;
    if (gesture.applySlop) {
      delta -= Math.sign(delta) * TOUCH_SCROLL_SLOP;
      gesture.applySlop = false;
    }
    gesture.lastX = point.x;
    gesture.lastY = point.y;
    if (!delta) return;
    if (axis === "y") scroller.scrollTop = scroller.scrollTop - delta;
    else scroller.scrollLeft = scroller.scrollLeft - delta;
  };
  const recordSample = (gesture, point) => {
    const time = typeof platform.now === "function" ? platform.now() : Date.now();
    gesture.samples.push({ x: point.x, y: point.y, t: time });
    const cutoff = time - SAMPLE_MAX_AGE;
    while (gesture.samples.length > 2 && gesture.samples[0].t < cutoff) gesture.samples.shift();
  };
  const startFling = (scroller, axis, velocity) => {
    cancelFling();
    if (!(Math.abs(velocity) > FLING_MIN_VELOCITY)) return;
    const probe = globalThis.__typoraDragScrollProbe;
    if (probe) probe.flings = (probe.flings || 0) + 1;
    const root = getRoot();
    if (!root || root !== scroller && !root.contains(scroller)) return;
    const state = { scroller, axis, velocity, rafId: null };
    let lastTime = typeof platform.now === "function" ? platform.now() : Date.now();
    const step = () => {
      if (fling !== state) return;
      const now = typeof platform.now === "function" ? platform.now() : Date.now();
      let dt = now - lastTime;
      lastTime = now;
      if (!(dt > 0) || dt > 100) dt = 16.67;
      const before = axis === "y" ? state.scroller.scrollTop : state.scroller.scrollLeft;
      const next = before + state.velocity * dt;
      if (axis === "y") state.scroller.scrollTop = next;
      else state.scroller.scrollLeft = next;
      const after = axis === "y" ? state.scroller.scrollTop : state.scroller.scrollLeft;
      state.velocity *= Math.pow(FLING_FRICTION_PER_FRAME, dt / 16.67);
      if (Math.abs(after - before) < 1e-3 || Math.abs(state.velocity) < FLING_STOP_VELOCITY) {
        fling = null;
        return;
      }
      state.rafId = platform.raf(step);
    };
    fling = state;
    state.rafId = platform.raf(step);
  };
  const refreshHover = (knownHit = void 0, canReuse = false) => {
    const root = getRoot();
    if (hovered && (!root || !root.contains(hovered))) {
      hovered.classList.remove("hover");
      hovered = null;
    }
    if (coarsePointer) {
      setHover(null);
      return;
    }
    if (!root || !lastPoint) return;
    if (canReuse) {
      setHover(knownHit || null);
      return;
    }
    flushLayout();
    setHover(nearestInteractive(hitTest(root, lastPoint.x, lastPoint.y)));
  };
  platform.onTouchStart((event) => {
    const point = toLocal(event);
    cancelFling();
    lastPoint = point;
    startPoint = point;
    if (typeof notePointerInput === "function") notePointerInput();
    const hitNode = hitTest(getRoot(), point.x, point.y);
    const target = nearestInteractive(hitNode);
    pressed = target;
    setPressed(target);
    scrollGesture = null;
    if (globalThis.__typoraDisableTouchDragScroll !== true && hitNode) {
      const scrollers = scrollAncestorsOf(hitNode);
      if (scrollers.length) {
        scrollGesture = {
          scrollers,
          locked: false,
          axis: null,
          scroller: null,
          startX: point.x,
          startY: point.y,
          lastX: point.x,
          lastY: point.y,
          applySlop: false,
          samples: []
        };
        recordSample(scrollGesture, point);
      }
    }
    if (target && typeof target.focus === "function") target.focus();
    if (target) {
      target.dispatchEvent({
        type: "pointerdown",
        clientX: point.x,
        clientY: point.y,
        // 主键按下：游戏普遍用 `event.button === 0` 过滤左键（羊了个羊的拾取就是这么
        // 开头的）。缺了它所有指针处理都会在第一个判断处静默退出。
        button: 0,
        buttons: 1,
        pointerId: POINTER_ID,
        pointerType: "mouse",
        isPrimary: true,
        touches: event.touches,
        changedTouches: event.changedTouches,
        bubbles: true
      });
    }
  });
  platform.onTouchMove((event) => {
    const point = toLocal(event);
    lastPoint = point;
    if (scrollGesture && globalThis.__typoraDisableTouchDragScroll !== true) {
      const gesture = scrollGesture;
      recordSample(gesture, point);
      if (!gesture.locked && !gesture.dismissed) {
        const dx = point.x - gesture.startX;
        const dy = point.y - gesture.startY;
        if (Math.abs(dx) >= TOUCH_SCROLL_SLOP || Math.abs(dy) >= TOUCH_SCROLL_SLOP) {
          const horizontal = Math.abs(dx) > Math.abs(dy);
          const axis = horizontal ? "x" : "y";
          const fingerDelta = horizontal ? dx : dy;
          const axisScrollers = gesture.scrollers.filter((node) => scrollAxisOf(node, axis) > 0.01);
          const scroller = axisScrollers.find((node) => canScrollToward(node, axis, fingerDelta)) || axisScrollers[0] || null;
          if (!scroller) {
            gesture.dismissed = true;
          } else {
            gesture.locked = true;
            gesture.axis = axis;
            gesture.scroller = scroller;
            gesture.lastX = gesture.startX;
            gesture.lastY = gesture.startY;
            gesture.applySlop = true;
            const probe = globalThis.__typoraDragScrollProbe;
            if (probe) probe.drags = (probe.drags || 0) + 1;
            if (pressed) {
              pressed.dispatchEvent({
                type: "pointercancel",
                clientX: point.x,
                clientY: point.y,
                pointerId: POINTER_ID,
                pointerType: "mouse",
                isPrimary: true,
                touches: event.touches,
                changedTouches: event.changedTouches,
                bubbles: true
              });
            }
            pressed = null;
            setPressed(null);
          }
        }
      }
      if (gesture.locked && gesture.scroller) {
        applyDragScroll(gesture, point);
        return;
      }
    }
    const coarseSkipHover = coarsePointer && globalThis.__typoraDisableCoarseHoverSkip !== true;
    let hit = null;
    if (!coarseSkipHover) {
      hit = nearestInteractive(hitTest(getRoot(), point.x, point.y));
      setHover(hit);
    } else if (hovered) {
      setHover(null);
    }
    const target = pressed || (globalThis.__typoraDisableInputFastPath === true ? nearestInteractive(hitTest(getRoot(), point.x, point.y)) : hit || (hit = nearestInteractive(hitTest(getRoot(), point.x, point.y))));
    if (target) {
      target.dispatchEvent({
        type: "pointermove",
        clientX: point.x,
        clientY: point.y,
        pointerId: POINTER_ID,
        pointerType: "mouse",
        isPrimary: true,
        touches: event.touches,
        changedTouches: event.changedTouches,
        bubbles: true
      });
    }
  });
  platform.onTouchEnd((event) => {
    const point = toLocal(event);
    lastPoint = point;
    if (scrollGesture && scrollGesture.locked && scrollGesture.scroller) {
      const gesture = scrollGesture;
      scrollGesture = null;
      const samples = gesture.samples;
      let velocity = 0;
      if (samples.length >= 2) {
        const last = samples[samples.length - 1];
        const now = typeof platform.now === "function" ? platform.now() : Date.now();
        if (now - last.t <= SAMPLE_MAX_AGE) {
          const first = samples[0];
          const dt = last.t - first.t;
          if (dt > 0) {
            velocity = (gesture.axis === "y" ? first.y - last.y : first.x - last.x) / dt;
          }
        }
      }
      startFling(gesture.scroller, gesture.axis, velocity);
      refreshHover(void 0, false);
      setPressed(null);
      pressed = null;
      startPoint = null;
      return;
    }
    scrollGesture = null;
    const hit = nearestInteractive(hitTest(getRoot(), point.x, point.y));
    const target = pressed || hit;
    const epochBefore = typeof mutationEpoch === "function" ? mutationEpoch() : null;
    if (target) {
      target.dispatchEvent({
        type: "pointerup",
        clientX: point.x,
        clientY: point.y,
        pointerId: POINTER_ID,
        pointerType: "mouse",
        isPrimary: true,
        button: 0,
        buttons: 0,
        touches: event.touches,
        changedTouches: event.changedTouches,
        bubbles: true
      });
      const moved = startPoint ? Math.hypot(point.x - startPoint.x, point.y - startPoint.y) : Infinity;
      if (hit === pressed && target === pressed && moved < 12) {
        target.dispatchEvent({ type: "click", clientX: point.x, clientY: point.y, bubbles: true });
      }
    }
    const rootAfter = getRoot();
    const layoutPending = !!(rootAfter && rootAfter.dirty && rootAfter.dirty.layout);
    const unchanged = epochBefore != null && typeof mutationEpoch === "function" && mutationEpoch() === epochBefore;
    const reuseHit = globalThis.__typoraDisableRefreshHoverFastPath !== true && unchanged && !layoutPending;
    refreshHover(hit, reuseHit);
    setPressed(null);
    pressed = null;
    startPoint = null;
  });
  if (typeof platform.onWheel === "function") {
    platform.onWheel((event) => {
      const canvas = getCanvas();
      const rect = canvas?.getBoundingClientRect?.();
      const x = Number(event.clientX || 0) - (rect?.left || 0);
      const y = Number(event.clientY || 0) - (rect?.top || 0);
      const hit = hitTest(getRoot(), x, y);
      if (!hit) return;
      let scroller = null;
      for (let current = hit; current; current = current.parentElement) {
        if (isScrollContainer(layoutStyleOf(current))) {
          scroller = current;
          break;
        }
      }
      if (scroller) {
        scroller.scrollTop = scroller.scrollTop + (Number(event.deltaY) || 0);
        scroller.scrollLeft = scroller.scrollLeft + (Number(event.deltaX) || 0);
        return;
      }
      hit.dispatchEvent({
        type: "wheel",
        clientX: x,
        clientY: y,
        deltaX: Number(event.deltaX) || 0,
        deltaY: Number(event.deltaY) || 0,
        deltaMode: Number(event.deltaMode) || 0,
        bubbles: true
      });
    });
  }
  return {
    hitTest: (x, y) => nearestInteractive(hitTest(getRoot(), x, y)),
    getHovered: () => hovered
  };
}

// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/boot.js
setElementFromPointHook((hitRoot, x, y) => {
  flushLayout();
  return hitTest(hitRoot, x, y);
});
var domCanvasFactory = null;
var domCanvasSource = "polyfill";
try {
  const factory = createCanvasNode || canvas_default;
  if (typeof factory === "function") {
    domCanvasFactory = factory;
    domCanvasSource = "dom/canvas.js";
  }
} catch {
}
function createPolyfillCanvasNode(platform, attrs = {}) {
  const width = Math.max(1, Number(attrs.width) || 300);
  const height = Math.max(1, Number(attrs.height) || 150);
  const canvasRef = platform.createCanvas(width, height);
  const node = new UINode("canvas", { attrs: { ...attrs } });
  node.width = width;
  node.height = height;
  node.intrinsicSize = { width, height };
  node.attrs.canvasRef = canvasRef;
  node.getContext = (type = "2d") => canvasRef.getContext(type);
  node.toDataURL = (...args) => canvasRef.toDataURL ? canvasRef.toDataURL(...args) : "";
  return node;
}
function sortRules(rules = []) {
  return [...rules].sort((left, right) => {
    const important = (left.important ? 1 : 0) - (right.important ? 1 : 0);
    if (important !== 0) return important;
    const a = left.specificity || [0, 0, 0];
    const b = right.specificity || [0, 0, 0];
    for (let index = 0; index < 3; index++) {
      const delta = (Number(a[index]) || 0) - (Number(b[index]) || 0);
      if (delta !== 0) return delta;
    }
    return (Number(left.order) || 0) - (Number(right.order) || 0);
  });
}
function applyBaselineStyle(node, data, context) {
  const ruleKeys = /* @__PURE__ */ new Set();
  const write = (key, value, fromRule) => {
    node.style[key] = value;
    if (fromRule) ruleKeys.add(key);
    else ruleKeys.delete(key);
  };
  for (const [key, value] of Object.entries(uaStyleFor(node.tagName, node.attrs))) write(key, value, true);
  const lateImportant = [];
  const hiddenAtBoot = Object.prototype.hasOwnProperty.call(node.attrs, "hidden");
  const isHiddenRule = (selector) => hiddenAtBoot && /\[hidden\]/.test(String(selector || ""));
  const writeRuleStyle = (rule) => {
    const skipDisplay = isHiddenRule(rule.selector);
    for (const [key, value] of Object.entries(rule.style)) {
      if (skipDisplay && key === "display") continue;
      write(key, value, true);
    }
  };
  for (const rule of context.rules) {
    if (!rule.style) continue;
    if (rule.media && !ruleMediaMatches(rule)) continue;
    if (!matches(node, rule.selector)) continue;
    if (rule.important) {
      lateImportant.push(rule);
      continue;
    }
    writeRuleStyle(rule);
  }
  for (const [key, value] of Object.entries(data.style || {})) write(key, value, false);
  for (const rule of lateImportant) writeRuleStyle(rule);
  node._bootRuleKeys = ruleKeys;
}
function textForWhiteSpace(folded, source, keyword) {
  if (keyword === "pre" || keyword === "pre-wrap" || keyword === "break-spaces") return String(source);
  if (keyword === "pre-line") return String(source).replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n");
  return folded;
}
function resolveRawText(node) {
  if (!node) return;
  if (node.nodeType === 3) {
    const raw = node._rawText;
    if (raw != null && raw !== node._text) {
      let keyword = "normal";
      try {
        if (node.parentElement) keyword = String(layoutStyleOf(node.parentElement).whiteSpace || "normal").trim().toLowerCase();
      } catch {
        keyword = "normal";
      }
      node._text = textForWhiteSpace(node._text, raw, keyword);
    }
    node._rawText = null;
    return;
  }
  for (const child of node._children || []) resolveRawText(child);
}
function buildNode(data, context, parent = null) {
  if (!data) return null;
  const tag = String(data.tag || "div");
  const classes = Array.isArray(data.classes) ? data.classes : [];
  const classText = classes.join(" ");
  if (tag === "#text") {
    const node2 = new UINode("#text");
    node2._text = data.text ?? "";
    if (data.raw != null) node2._rawText = String(data.raw);
    if (parent) parent.appendChild(node2);
    return node2;
  }
  const attrs = { ...data.attrs || {} };
  if (data.id) attrs.id = data.id;
  if (classText) attrs.class = classText;
  let node;
  if (tag.toLowerCase() === "canvas") {
    node = context.canvasFactory(context.platform, attrs);
    if (!node || typeof node.appendChild !== "function") {
      throw new Error("[boot] createCanvasNode(platform, attrs) \u5FC5\u987B\u8FD4\u56DE UINode \u517C\u5BB9\u7684 canvas \u8282\u70B9");
    }
    context.canvasNodes.push(node);
  } else {
    node = new UINode(tag, { attrs });
  }
  if (data.id) node.id = data.id;
  if (classText) node.className = classText;
  if (Object.prototype.hasOwnProperty.call(attrs, "hidden")) node.hidden = true;
  if (parent) parent.appendChild(node);
  applyBaselineStyle(node, data, context);
  for (const child of data.children || []) buildNode(child, context, node);
  if (node._children.length) {
    const merged = [];
    for (const child of node._children) {
      const last = merged[merged.length - 1];
      if (child.nodeType === 3 && last && last.nodeType === 3) {
        const folded = String(last._text) + String(child._text);
        if (last._rawText != null || child._rawText != null) {
          last._rawText = String(last._rawText != null ? last._rawText : last._text) + String(child._rawText != null ? child._rawText : child._text);
        }
        last._text = folded;
        continue;
      }
      merged.push(child);
    }
    node._children.length = 0;
    for (const child of merged) {
      child.parentElement = node;
      node._children.push(child);
    }
  }
  return node;
}
function boot(options = {}) {
  const { platform, compiled } = options;
  if (!platform) throw new Error("[boot] platform is required");
  if (!compiled || !compiled.root) throw new Error("[boot] compiled.root is required");
  setFontLineHeightProvider(
    typeof platform.fontLineHeight === "function" ? (font, sample) => platform.fontLineHeight(font, sample) : null
  );
  const platformInfo = typeof platform.getSystemInfoSync === "function" ? platform.getSystemInfoSync() || {} : {};
  const suppliedViewport = options.viewport || null;
  const viewport = {
    width: Number(suppliedViewport && suppliedViewport.width != null ? suppliedViewport.width : platformInfo.windowWidth ?? platformInfo.screenWidth ?? (compiled.viewport && compiled.viewport.width)) || 0,
    height: Number(suppliedViewport && suppliedViewport.height != null ? suppliedViewport.height : platformInfo.windowHeight ?? platformInfo.screenHeight ?? (compiled.viewport && compiled.viewport.height)) || 0
  };
  let reducedMotion = typeof options.reducedMotion === "boolean" ? options.reducedMotion : null;
  let colorScheme = options.colorScheme || null;
  try {
    const matchMedia = typeof globalThis.matchMedia === "function" ? globalThis.matchMedia.bind(globalThis) : null;
    if (matchMedia) {
      if (reducedMotion == null) reducedMotion = !!matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (colorScheme == null) colorScheme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }
  } catch {
  }
  const mediaEnv = {
    reducedMotion: reducedMotion === true,
    colorScheme: colorScheme || "light",
    pointerCoarse: platformInfo.pointerCoarse === true,
    devicePixelRatio: Number(platformInfo.pixelRatio) || 1
  };
  setMediaEnvironment(viewport, mediaEnv);
  const rules = sortRules(compiled.rules || []);
  setActiveRules(rules);
  setActivePseudoRules(compiled.pseudoRules || []);
  setActiveVariables({ ...compiled.variables || {}, ...compiled.dynamicVariables || {} });
  setActiveKeyframes(compiled.keyframes || {});
  const canvasFactory = options.createCanvasNode || domCanvasFactory || createPolyfillCanvasNode;
  const context = { platform, rules, canvasFactory, canvasNodes: [] };
  const root = buildNode(compiled.root, context);
  resolveRawText(root);
  const dom = installDomShim(platform, root, {
    installGlobals: options.installGlobals !== false,
    rules,
    variables: compiled.variables || {},
    pseudoRules: compiled.pseudoRules || [],
    viewport,
    reducedMotion: mediaEnv.reducedMotion,
    colorScheme: mediaEnv.colorScheme
  });
  return {
    root,
    dom,
    rules,
    canvasNodes: context.canvasNodes,
    canvasFactorySource: options.createCanvasNode ? "injected" : domCanvasSource
  };
}

// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/platform/interface.js
var REQUIRED = [
  "name",
  "strict",
  "createCanvas",
  "getSystemInfoSync",
  "onTouchStart",
  "onTouchMove",
  "onTouchEnd",
  "onShow",
  "onHide",
  "setStorageSync",
  "getStorageSync",
  "removeStorageSync",
  "request",
  "createAudio",
  "getLaunchQuery",
  "toTempFilePath",
  "getGPU",
  "now",
  "raf",
  "caf"
];
function assertPlatform(platform) {
  if (!platform || typeof platform !== "object") {
    throw new TypeError("Platform must be an object");
  }
  const missing = REQUIRED.filter((key) => !(key in platform));
  if (missing.length) {
    throw new Error(`[platform] missing methods: ${missing.join(", ")}`);
  }
  return platform;
}
function normalizeTouch(raw) {
  const list = (raw.changedTouches || raw.touches || [raw]).map((touch, index) => ({
    x: Number(touch.clientX ?? touch.x ?? touch.pageX ?? 0),
    y: Number(touch.clientY ?? touch.y ?? touch.pageY ?? 0),
    id: Number(touch.identifier ?? touch.id ?? index)
  }));
  return {
    touches: list,
    changedTouches: list,
    timeStamp: Number(raw.timeStamp ?? Date.now())
  };
}

// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/platform/browser.js
function createBrowserPlatform(options = {}) {
  const {
    strict = true,
    doc = globalThis.document,
    win = globalThis.window
  } = options;
  if (!doc || !win) {
    throw new Error("[platform:browser] requires document and window");
  }
  const listeners = {
    touchstart: /* @__PURE__ */ new Set(),
    touchmove: /* @__PURE__ */ new Set(),
    touchend: /* @__PURE__ */ new Set(),
    keydown: /* @__PURE__ */ new Set(),
    keyup: /* @__PURE__ */ new Set(),
    mousemove: /* @__PURE__ */ new Set(),
    mousedown: /* @__PURE__ */ new Set(),
    mouseup: /* @__PURE__ */ new Set(),
    wheel: /* @__PURE__ */ new Set(),
    show: /* @__PURE__ */ new Set(),
    hide: /* @__PURE__ */ new Set()
  };
  let firstCanvas = true;
  const emit = (type, payload) => {
    for (const fn of listeners[type] || []) fn(payload);
  };
  const platform = {
    name: "browser",
    strict,
    createCanvas(width = 1, height = 1) {
      const canvas = doc.createElement("canvas");
      canvas.width = Math.max(1, width | 0);
      canvas.height = Math.max(1, height | 0);
      if (firstCanvas) {
        firstCanvas = false;
        canvas.style.display = "block";
        doc.body.appendChild(canvas);
      }
      return canvas;
    },
    /**
     * The normal line box of a font, measured in the real document.
     *
     * Canvas metadata only ever describes the primary font, but a CJK line grows
     * to the strut of the fallback font that actually draws the glyphs. One
     * detached span answers it exactly; the layout caches the result per font.
     */
    fontLineHeight(font, sample = "Hg") {
      const body = doc.body;
      if (!body) return null;
      const wrap2 = doc.createElement("span");
      wrap2.style.cssText = "position:absolute;left:-9999px;top:0;margin:0;padding:0;border:0;line-height:normal;white-space:nowrap;visibility:hidden;pointer-events:none";
      wrap2.style.font = String(font || "");
      const pin = doc.createElement("span");
      pin.style.cssText = "display:inline-block;width:0;height:0;margin:0;padding:0;border:0";
      wrap2.appendChild(pin);
      wrap2.appendChild(doc.createTextNode(String(sample || "Hg")));
      body.appendChild(wrap2);
      const box = wrap2.getBoundingClientRect();
      const pinBox = pin.getBoundingClientRect();
      wrap2.remove();
      if (!(box.height > 0)) return null;
      const ascent = pinBox.bottom - box.top;
      return {
        height: box.height,
        ascent: Number.isFinite(ascent) && ascent > 0 ? Math.min(ascent, box.height) : null
      };
    },
    getSystemInfoSync() {
      return {
        screenWidth: win.innerWidth,
        screenHeight: win.innerHeight,
        windowWidth: win.innerWidth,
        windowHeight: win.innerHeight,
        pixelRatio: win.devicePixelRatio || 1,
        pointerCoarse: Boolean(win.matchMedia?.("(pointer: coarse)").matches || win.matchMedia?.("(hover: none)").matches),
        platform: "browser",
        benchmarkLevel: 4
      };
    },
    onTouchStart(cb) {
      listeners.touchstart.add(cb);
    },
    onTouchMove(cb) {
      listeners.touchmove.add(cb);
    },
    onTouchEnd(cb) {
      listeners.touchend.add(cb);
    },
    onKeyDown(cb) {
      listeners.keydown.add(cb);
    },
    onKeyUp(cb) {
      listeners.keyup.add(cb);
    },
    onMouseMove(cb) {
      listeners.mousemove.add(cb);
    },
    onMouseDown(cb) {
      listeners.mousedown.add(cb);
    },
    onMouseUp(cb) {
      listeners.mouseup.add(cb);
    },
    onWheel(cb) {
      listeners.wheel.add(cb);
    },
    onShow(cb) {
      listeners.show.add(cb);
    },
    onHide(cb) {
      listeners.hide.add(cb);
    },
    setStorageSync(key, value) {
      win.localStorage.setItem(String(key), JSON.stringify(value));
    },
    getStorageSync(key) {
      const raw = win.localStorage.getItem(String(key));
      if (raw == null) return "";
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    },
    removeStorageSync(key) {
      win.localStorage.removeItem(String(key));
    },
    async request(url, options2 = {}) {
      const response = await win.fetch(url, options2);
      const type = response.headers?.get?.("content-type") || "";
      const data = type.includes("json") ? await response.json() : await response.text();
      return { statusCode: response.status, data };
    },
    createAudio(src) {
      const audio = new win.Audio(src);
      return {
        play() {
          return audio.play();
        },
        stop() {
          audio.pause();
          audio.currentTime = 0;
        },
        setVolume(v) {
          audio.volume = Math.max(0, Math.min(1, v));
        },
        destroy() {
          audio.pause();
          audio.src = "";
        }
      };
    },
    postMessage(message, targetOrigin = "*") {
      if (win.parent === win) return false;
      win.parent.postMessage(message, targetOrigin);
      return true;
    },
    isEmbedded() {
      return win.parent !== win;
    },
    getLaunchQuery() {
      const query = {};
      const search = win.location.search.replace(/^\?/, "");
      for (const pair of search.split("&")) {
        if (!pair) continue;
        const [key, value = ""] = pair.split("=");
        query[decodeURIComponent(key)] = decodeURIComponent(value);
      }
      return query;
    },
    toTempFilePath(canvas, options2 = {}) {
      return Promise.resolve(canvas.toDataURL(options2.type || "image/png"));
    },
    getGPU() {
      return null;
    },
    now() {
      return win.performance ? win.performance.now() : Date.now();
    },
    /**
     * Decode an image source (data URI or page-relative path) into a drawable
     * element with its natural size. Without this the host has no `loadImage` at
     * all, so `<img>` never fired `load`, stayed 0x0 and painted nothing.
     */
    loadImage(src) {
      return new Promise((resolve) => {
        const image = new win.Image();
        image.onload = () => resolve({
          image,
          width: image.naturalWidth || image.width || 0,
          height: image.naturalHeight || image.height || 0
        });
        image.onerror = () => resolve(null);
        image.src = String(src == null ? "" : src);
      });
    },
    raf(cb) {
      return win.requestAnimationFrame(cb);
    },
    caf(id) {
      win.cancelAnimationFrame(id);
    }
  };
  const start = (event) => emit(event.type === "pointerdown" ? "touchstart" : event.type === "pointermove" ? "touchmove" : "touchend", normalizeTouch(event));
  win.addEventListener("pointerdown", start);
  win.addEventListener("pointermove", start);
  win.addEventListener("pointerup", start);
  win.addEventListener("pointercancel", start);
  const keyboardEventPayload = (event) => {
    const keyCode = Number(event.keyCode ?? event.which ?? 0);
    const which = Number(event.which ?? event.keyCode ?? 0);
    return {
      type: event.type || "keydown",
      key: event.key ?? event.keyName ?? "",
      code: event.code ?? "",
      location: Number(event.location) || 0,
      keyCode: Number.isFinite(keyCode) ? keyCode : 0,
      which: Number.isFinite(which) ? which : 0,
      charCode: Number(event.charCode) || 0,
      repeat: !!event.repeat,
      isComposing: !!event.isComposing,
      altKey: !!event.altKey,
      ctrlKey: !!event.ctrlKey,
      metaKey: !!event.metaKey,
      shiftKey: !!event.shiftKey,
      timeStamp: event.timeStamp
    };
  };
  win.addEventListener("keydown", (event) => emit("keydown", keyboardEventPayload(event)));
  win.addEventListener("keyup", (event) => emit("keyup", keyboardEventPayload(event)));
  const mouseEventPayload = (event, type) => {
    const numeric = (value, fallback = 0) => {
      const n = Number(value);
      return Number.isFinite(n) ? n : fallback;
    };
    const clientX = numeric(event.clientX);
    const clientY = numeric(event.clientY);
    return {
      type: event.type || type,
      clientX,
      clientY,
      screenX: numeric(event.screenX, clientX),
      screenY: numeric(event.screenY, clientY),
      movementX: numeric(event.movementX),
      movementY: numeric(event.movementY),
      offsetX: numeric(event.offsetX, clientX),
      offsetY: numeric(event.offsetY, clientY),
      button: numeric(event.button),
      buttons: numeric(event.buttons),
      detail: numeric(event.detail),
      ctrlKey: !!event.ctrlKey,
      shiftKey: !!event.shiftKey,
      altKey: !!event.altKey,
      metaKey: !!event.metaKey,
      timeStamp: event.timeStamp
    };
  };
  win.addEventListener("mousemove", (event) => emit("mousemove", mouseEventPayload(event, "mousemove")));
  win.addEventListener("mousedown", (event) => emit("mousedown", mouseEventPayload(event, "mousedown")));
  win.addEventListener("mouseup", (event) => emit("mouseup", mouseEventPayload(event, "mouseup")));
  win.addEventListener("wheel", (event) => {
    emit("wheel", event);
    event.preventDefault();
  }, { passive: false });
  doc.addEventListener("visibilitychange", () => {
    emit(doc.hidden ? "hide" : "show", { timeStamp: Date.now() });
  });
  return assertPlatform(platform);
}

// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/layout/taffy.js
var EDGE_ORDER2 = ["top", "right", "bottom", "left"];
var DISPLAY_NAMES = {
  flex: "Flex",
  "inline-flex": "Flex",
  block: "Block",
  "inline-block": "Block",
  inline: "Block",
  grid: "Grid",
  "inline-grid": "Grid",
  none: "None"
};
var POSITION_NAMES = { static: "Static", relative: "Relative", absolute: "Absolute", fixed: "Absolute", sticky: "Relative" };
var DIRECTION_NAMES = { row: "Row", "row-reverse": "RowReverse", column: "Column", "column-reverse": "ColumnReverse" };
var WRAP_NAMES = { nowrap: "NoWrap", wrap: "Wrap", "wrap-reverse": "WrapReverse" };
var JUSTIFY_NAMES = {
  "flex-start": "FlexStart",
  start: "Start",
  center: "Center",
  "flex-end": "FlexEnd",
  end: "End",
  "space-between": "SpaceBetween",
  "space-around": "SpaceAround",
  "space-evenly": "SpaceEvenly",
  stretch: "Stretch"
};
var ALIGN_ITEMS_NAMES = {
  stretch: "Stretch",
  normal: "Stretch",
  "flex-start": "FlexStart",
  start: "Start",
  center: "Center",
  "flex-end": "FlexEnd",
  end: "End",
  baseline: "Baseline"
};
var ALIGN_CONTENT_NAMES = JUSTIFY_NAMES;
var ALIGN_SELF_NAMES = {
  auto: "Auto",
  stretch: "Stretch",
  "flex-start": "FlexStart",
  start: "Start",
  center: "Center",
  "flex-end": "FlexEnd",
  end: "End",
  baseline: "Baseline"
};
var enumValue = (module, enumName, table, input) => {
  if (input == null) return void 0;
  const name = table[String(input).trim().toLowerCase()];
  if (!name) return void 0;
  const values = module[enumName];
  return values ? values[name] : void 0;
};
function dimension(value) {
  if (value == null || value === "") return "auto";
  if (typeof value === "number") return Number.isFinite(value) ? value : "auto";
  const text = String(value).trim();
  if (!text || text === "auto") return "auto";
  if (text.endsWith("%")) return text;
  const parsed = parseFloat(text);
  return Number.isFinite(parsed) ? parsed : "auto";
}
function lengthPercentage(value, fallback = 0) {
  const resolved = dimension(value);
  return resolved === "auto" ? fallback : resolved;
}
function boxRect(source, name) {
  const tokens = edgeTokens(source[name]);
  const result = { top: null, right: null, bottom: null, left: null };
  let declared = false;
  if (tokens) {
    declared = true;
    for (let index = 0; index < EDGE_ORDER2.length; index++) result[EDGE_ORDER2[index]] = tokens[index];
  }
  for (const side of EDGE_ORDER2) {
    const value = source[name + side[0].toUpperCase() + side.slice(1)];
    if (value == null || value === "") continue;
    result[side] = value;
    declared = true;
  }
  return declared ? result : null;
}
function mapRect(rect, convert) {
  return {
    left: convert(rect.left),
    right: convert(rect.right),
    top: convert(rect.top),
    bottom: convert(rect.bottom)
  };
}
var inlineLength = (value) => dimension(value) === "auto" ? 0 : dimension(value);
var TRACK_KEYWORDS = /* @__PURE__ */ new Set(["auto", "min-content", "max-content"]);
function trackValue(value) {
  if (value == null) return "auto";
  if (typeof value === "number") return Number.isFinite(value) ? value : "auto";
  const text = String(value).trim();
  if (!text) return "auto";
  if (TRACK_KEYWORDS.has(text)) return text;
  if (text.endsWith("%") || text.endsWith("fr")) return text;
  const parsed = parseFloat(text);
  return Number.isFinite(parsed) ? parsed : "auto";
}
function toTaffyTrack(track) {
  return { min: trackValue(track.min), max: trackValue(track.max) };
}
function toPlacement(part) {
  if (part == null || part === "") return "auto";
  if (typeof part === "number") return Number.isFinite(part) ? part : "auto";
  const text = String(part).trim();
  const span = /^span\s+(\d+)$/i.exec(text);
  if (span) return { span: Number(span[1]) };
  const numeric = parseFloat(text);
  return Number.isFinite(numeric) ? numeric : "auto";
}
function gridPlacement(value, start, end) {
  const pickStart = (part) => start != null ? start : part;
  const pickEnd = (part) => end != null ? end : part;
  if (value != null && typeof value === "object") {
    return { start: toPlacement(value.start ?? value.line), end: toPlacement(value.end) };
  }
  if (value != null) {
    const parts = String(value).split("/");
    return {
      start: toPlacement(pickStart(parts[0])),
      end: toPlacement(pickEnd(parts.length > 1 ? parts[1] : null))
    };
  }
  if (start == null && end == null) return null;
  return { start: toPlacement(start), end: toPlacement(end) };
}
function createTaffyBackend(options = {}) {
  const measureText = typeof options.measureText === "function" ? options.measureText : (node, available) => {
    const size = measureNode(node, available && available.width > 0 ? available.width : 0);
    return { width: size.width, height: size.height };
  };
  const autoInit = options.autoInit !== false;
  let module = options.taffy || null;
  let tree = null;
  let ready = false;
  let initPromise = null;
  let initError = null;
  let rootNode = null;
  let rootSize = null;
  let structuralDirty = true;
  let measured = false;
  let nodeIds = /* @__PURE__ */ new WeakMap();
  let records = /* @__PURE__ */ new Map();
  const pending = [];
  const failure = { last: null, reported: false };
  function init() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      if (!module) module = await import("taffy-layout");
      if (typeof module.loadTaffy === "function") await module.loadTaffy();
      tree = new module.TaffyTree();
      tree.disableRounding();
      ready = true;
      return void 0;
    })().catch((error) => {
      initError = error;
      throw error;
    });
    return initPromise;
  }
  if (autoInit) init().catch(() => {
  });
  function layoutChildren(node) {
    const out = [];
    for (const child of node._children || []) {
      if (child.nodeType === 3) {
        if (String(child._text || "").trim()) out.push(child);
      } else {
        out.push(child);
      }
    }
    return out;
  }
  function makeStyle(node) {
    const style = new module.Style();
    const source = node.style || {};
    const boxSizing = enumValue(module, "BoxSizing", { "border-box": "BorderBox", "content-box": "ContentBox" }, source.boxSizing);
    style.boxSizing = boxSizing !== void 0 ? boxSizing : module.BoxSizing.ContentBox;
    if (!node.visible) {
      style.display = module.Display.None;
    } else {
      const display = enumValue(module, "Display", DISPLAY_NAMES, source.display);
      style.display = display === void 0 ? module.Display.Block : display;
    }
    const position = enumValue(module, "Position", POSITION_NAMES, source.position);
    style.position = position === void 0 ? module.Position.Static : position;
    const direction = enumValue(module, "FlexDirection", DIRECTION_NAMES, source.flexDirection);
    if (direction !== void 0) style.flexDirection = direction;
    const wrap2 = enumValue(module, "FlexWrap", WRAP_NAMES, source.flexWrap);
    if (wrap2 !== void 0) style.flexWrap = wrap2;
    const justify = enumValue(module, "JustifyContent", JUSTIFY_NAMES, source.justifyContent);
    if (justify !== void 0) style.justifyContent = justify;
    const alignItems = enumValue(module, "AlignItems", ALIGN_ITEMS_NAMES, source.alignItems);
    if (alignItems !== void 0) style.alignItems = alignItems;
    const alignContent = enumValue(module, "AlignContent", ALIGN_CONTENT_NAMES, source.alignContent);
    if (alignContent !== void 0) style.alignContent = alignContent;
    const alignSelf = enumValue(module, "AlignSelf", ALIGN_SELF_NAMES, source.alignSelf);
    if (alignSelf !== void 0) style.alignSelf = alignSelf;
    const placeItems = source.placeItems != null ? String(source.placeItems).trim().split(/\s+/) : null;
    if (placeItems && placeItems.length) {
      if (source.alignItems == null) {
        const placeAlign = enumValue(module, "AlignItems", ALIGN_ITEMS_NAMES, placeItems[0]);
        if (placeAlign !== void 0) style.alignItems = placeAlign;
      }
      const justifyName = placeItems.length > 1 ? placeItems[1] : placeItems[0];
      const placeJustify = enumValue(module, "AlignItems", ALIGN_SELF_NAMES, justifyName);
      if (placeJustify !== void 0) style.justifyItems = placeJustify;
    }
    const justifyItems = enumValue(module, "AlignItems", ALIGN_SELF_NAMES, source.justifyItems);
    if (justifyItems !== void 0) style.justifyItems = justifyItems;
    const columns = parseTrackList(source.gridTemplateColumns);
    if (columns) style.gridTemplateColumns = columns.map(toTaffyTrack);
    const rows = parseTrackList(source.gridTemplateRows);
    if (rows) style.gridTemplateRows = rows.map(toTaffyTrack);
    const column = gridPlacement(source.gridColumn, source.gridColumnStart, source.gridColumnEnd);
    if (column) style.gridColumn = column;
    const row = gridPlacement(source.gridRow, source.gridRowStart, source.gridRowEnd);
    if (row) style.gridRow = row;
    if (source.width != null || source.height != null) {
      style.size = { width: dimension(source.width), height: dimension(source.height) };
    }
    if (node === rootNode && rootSize) {
      style.size = {
        width: source.width != null ? dimension(source.width) : rootSize.width,
        height: source.height != null ? dimension(source.height) : rootSize.height
      };
    }
    const intrinsic = node.intrinsicSize;
    if (intrinsic && node.nodeType === 1) {
      const intrinsicWidth = Number(intrinsic.width);
      const intrinsicHeight = Number(intrinsic.height);
      if (intrinsicWidth > 0 && intrinsicHeight > 0) {
        const declaredWidth = source.width != null;
        const declaredHeight = source.height != null;
        if (!declaredWidth && !declaredHeight) {
          style.size = { width: dimension(intrinsicWidth), height: dimension(intrinsicHeight) };
        } else if (declaredWidth !== declaredHeight) {
          style.aspectRatio = aspectOf(source) || intrinsicWidth / intrinsicHeight;
        }
      }
    }
    if (source.minWidth != null || source.minHeight != null) {
      style.minSize = { width: dimension(source.minWidth), height: dimension(source.minHeight) };
    }
    if (source.maxWidth != null || source.maxHeight != null) {
      style.maxSize = { width: dimension(source.maxWidth), height: dimension(source.maxHeight) };
    }
    const padding = boxRect(source, "padding");
    if (padding) style.padding = mapRect(padding, inlineLength);
    const margin = boxRect(source, "margin");
    if (margin) style.margin = mapRect(margin, dimension);
    const insets = { left: "auto", right: "auto", top: "auto", bottom: "auto" };
    const insetTokens = edgeTokens(source.inset);
    if (insetTokens) {
      for (let index = 0; index < EDGE_ORDER2.length; index++) insets[EDGE_ORDER2[index]] = dimension(insetTokens[index]);
    }
    for (const side of EDGE_ORDER2) {
      if (source[side] != null && source[side] !== "") insets[side] = dimension(source[side]);
    }
    style.inset = insets;
    if (source.gap != null || source.rowGap != null || source.columnGap != null) {
      const pair = gapPair(source);
      style.gap = {
        width: lengthPercentage(pair.column, 0),
        height: lengthPercentage(pair.row, 0)
      };
    }
    if (source.flexGrow != null) style.flexGrow = Number(source.flexGrow) || 0;
    else if (typeof source.flex === "number") style.flexGrow = source.flex;
    if (source.flexShrink != null) style.flexShrink = Number(source.flexShrink) || 0;
    if (source.flexBasis != null) style.flexBasis = dimension(source.flexBasis);
    const ratio = aspectOf(source);
    if (ratio > 0) style.aspectRatio = ratio;
    const overflow = String(source.overflow || "");
    if (overflow === "hidden") style.overflow = { x: module.Overflow.Hidden, y: module.Overflow.Hidden };
    else if (overflow === "clip") style.overflow = { x: module.Overflow.Clip, y: module.Overflow.Clip };
    return style;
  }
  function applyStyle(node, id) {
    const style = makeStyle(node);
    try {
      tree.setStyle(id, style);
    } finally {
      style.free();
    }
  }
  function rebuild() {
    if (tree) tree.free();
    tree = new module.TaffyTree();
    tree.disableRounding();
    nodeIds = /* @__PURE__ */ new WeakMap();
    records = /* @__PURE__ */ new Map();
    measured = false;
    const build = (node) => {
      const children = layoutChildren(node);
      const childIds = children.map(build);
      const style = makeStyle(node);
      let id;
      try {
        id = childIds.length ? tree.newWithChildren(style, childIds) : tree.newLeaf(style);
      } finally {
        style.free();
      }
      nodeIds.set(node, id);
      if (node.id) records.set(String(node.id), node);
      if (node.nodeType === 3) {
        tree.setNodeContext(id, { node });
        measured = true;
      }
      return id;
    };
    build(rootNode);
    structuralDirty = false;
  }
  function restyle() {
    let changed = false;
    const visit = (node) => {
      if (changed) return;
      const id = nodeIds.get(node);
      if (id === void 0) {
        changed = true;
        return;
      }
      applyStyle(node, id);
      const children = layoutChildren(node);
      if (children.length !== tree.childCount(id)) {
        changed = true;
        return;
      }
      for (const child of children) visit(child);
    };
    visit(rootNode);
    if (changed) rebuild();
  }
  function flush() {
    if (!pending.length) return;
    for (const operation of pending.splice(0)) {
      if (operation.type === "update") {
        const node = operation.node || findNode(operation.id);
        if (node && operation.patch) Object.assign(node.style, operation.patch);
      } else if (operation.type === "insert") {
        const parent = operation.parentId == null ? rootNode : findNode(operation.parentId);
        if (parent && operation.node) parent.appendChild(operation.node);
        structuralDirty = true;
      } else if (operation.type === "remove") {
        const node = findNode(operation.id);
        if (node && node.parentElement) node.parentElement.removeChild(node);
        structuralDirty = true;
      }
    }
  }
  function findNode(id) {
    if (id == null || id === "") return null;
    const direct = records.get(String(id));
    if (direct) return direct;
    let found = null;
    const visit = (node) => {
      if (found) return;
      if (String(node.id) === String(id)) {
        found = node;
        return;
      }
      for (const child of node._children || []) visit(child);
    };
    if (rootNode) visit(rootNode);
    return found;
  }
  const measure = (known, available, id, context, style) => {
    if (style && typeof style.free === "function") style.free();
    const knownWidth = known.width;
    const knownHeight = known.height;
    if (knownWidth != null && knownHeight != null) return { width: knownWidth, height: knownHeight };
    const availableWidth = typeof available.width === "number" ? available.width : null;
    const availableHeight = typeof available.height === "number" ? available.height : null;
    let size = null;
    try {
      size = measureText(context.node, {
        width: knownWidth != null ? knownWidth : availableWidth,
        height: knownHeight != null ? knownHeight : availableHeight
      });
    } catch (error) {
      failure.last = error;
    }
    const width = knownWidth != null ? knownWidth : Math.max(0, Number(size && size.width) || 0);
    const height = knownHeight != null ? knownHeight : Math.max(0, Number(size && size.height) || 0);
    return { width, height };
  };
  function readBack() {
    const visit = (node, parentX, parentY) => {
      const id = nodeIds.get(node);
      if (id === void 0) return;
      const layout2 = tree.getLayout(id);
      const x = parentX + layout2.x;
      const y = parentY + layout2.y;
      const w = layout2.width;
      const h = layout2.height;
      layout2.free();
      node.layout = { x, y, w, h };
      const overflow = String((node.style || {}).overflow || "");
      node._clip = overflow === "hidden" || overflow === "clip";
      for (const child of layoutChildren(node)) visit(child, x, y);
    };
    visit(rootNode, 0, 0);
    if (rootNode.dirty) rootNode.dirty.layout = false;
  }
  return {
    kind: "taffy",
    get ready() {
      return ready;
    },
    get error() {
      return initError;
    },
    get lastFailure() {
      return failure.last;
    },
    init,
    mount(node) {
      rootNode = node || null;
      structuralDirty = true;
    },
    update(id, patch) {
      pending.push({ type: "update", id, node: findNode(id), patch });
    },
    insert(parentId, node) {
      pending.push({ type: "insert", parentId, node });
    },
    remove(id) {
      pending.push({ type: "remove", id });
    },
    compute(viewport) {
      if (!ready) {
        throw new Error("taffy layout backend is not ready: await backend.init() before compute()");
      }
      if (!rootNode) return;
      rootSize = {
        width: Number(viewport && viewport.width) || 0,
        height: Number(viewport && viewport.height) || 0
      };
      flush();
      if (structuralDirty) rebuild();
      else restyle();
      const rootId = nodeIds.get(rootNode);
      if (rootId === void 0) throw new Error("taffy layout backend lost the root node id");
      const available = {
        width: Number(viewport && viewport.width) || 0,
        height: Number(viewport && viewport.height) || 0
      };
      try {
        if (measured) tree.computeLayoutWithMeasure(rootId, available, measure);
        else tree.computeLayout(rootId, available);
      } catch (error) {
        failure.last = error;
        throw new Error("taffy layout computation failed: " + (error && error.message ? error.message : error));
      }
      readBack();
    },
    rect(id) {
      const node = findNode(id);
      if (!node || !node.layout) return { x: 0, y: 0, width: 0, height: 0 };
      const { x, y, w, h } = node.layout;
      return { x, y, width: w, height: h };
    },
    dispose() {
      if (tree) {
        try {
          tree.free();
        } catch (error) {
          failure.last = error;
        }
      }
      tree = null;
      ready = false;
      initPromise = null;
      rootNode = null;
      nodeIds = /* @__PURE__ */ new WeakMap();
      records = /* @__PURE__ */ new Map();
      pending.length = 0;
      structuralDirty = true;
    }
  };
}

// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/layout/index.js
var FACTORIES = {
  js: createJsBackend,
  taffy: createTaffyBackend
};
var defaultKind = "js";
var defaultOptions = {};
var defaultInstance = null;
var fallbackInstance = null;
var lastFallback = null;
function createBackend(kind = "js", options = {}) {
  const factory = FACTORIES[kind];
  if (!factory) throw new Error('Unknown layout backend "' + kind + '" (expected ' + Object.keys(FACTORIES).join("/") + ")");
  return factory(options);
}
function registerBackend(kind, factory) {
  if (typeof factory !== "function") throw new Error("backend factory must be a function");
  FACTORIES[kind] = factory;
  if (defaultInstance && defaultInstance.kind === kind) defaultInstance = null;
  return kind;
}
function setDefaultBackend(kind = "js", options = {}) {
  if (!FACTORIES[kind]) throw new Error('Unknown layout backend "' + kind + '" (expected js or taffy)');
  if (defaultInstance && defaultInstance.kind !== kind) defaultInstance.dispose?.();
  defaultKind = kind;
  defaultOptions = options;
  defaultInstance = null;
  lastFallback = null;
  return getBackend();
}
function getBackend() {
  if (!defaultInstance) defaultInstance = createBackend(defaultKind, defaultOptions);
  return defaultInstance;
}
function getFallback() {
  if (!fallbackInstance) fallbackInstance = createJsBackend();
  return fallbackInstance;
}
function computeWithJs(root, viewport) {
  const backend = getFallback();
  backend.mount(root);
  backend.compute(viewport);
}
function warnOnce(backend, error) {
  if (backend.failureReported) return;
  backend.failureReported = true;
  if (typeof console !== "undefined" && console.warn) {
    console.warn("[compat] " + backend.kind + " layout backend unavailable, using js:", error && error.message ? error.message : error);
  }
}
function layout(root, viewport, options = {}) {
  syncPseudoElements(root);
  const backend = getBackend();
  if (backend.kind !== "js" && !backend.ready) {
    lastFallback = new Error('backend "' + backend.kind + '" is not ready');
    computeWithJs(root, viewport);
    return root;
  }
  backend.mount(root);
  try {
    backend.compute(viewport, options);
  } catch (error) {
    lastFallback = error;
    warnOnce(backend, error);
    computeWithJs(root, viewport);
  }
  return root;
}

// D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src/ui/painter.js
function isDirty(root) {
  if (!root) return false;
  const dirty = root.dirty;
  if (globalThis.__typoraDisableFastIsDirty !== true) {
    return Boolean(dirty && (dirty.paint || dirty.layout));
  }
  if (dirty && (dirty.paint || dirty.layout)) return true;
  for (const child of root._children || []) {
    if (child && child.dirty && isDirty(child)) return true;
  }
  return false;
}
export {
  TreeMutationObserver,
  baseLayoutStyleOf,
  boot,
  clearDirtyNodes,
  clearLayoutSources,
  createBrowserPlatform,
  createInput,
  firstLineStyleOf,
  isDirty,
  layout,
  layoutPlan,
  layoutStyleOf,
  layoutVersion,
  mediaViewportOf,
  peekPaintSources,
  pendingInvalidationCount,
  recordViewportInvalidation,
  registerBackend,
  resolvedFontPxOf,
  rootFontSizeOf,
  setDefaultBackend,
  setLayoutHost,
  setTextWidthHook,
  takeInvalidations,
  takePaintSources,
  tickAnimations,
  transformMatrix,
  transformOrigin
};
