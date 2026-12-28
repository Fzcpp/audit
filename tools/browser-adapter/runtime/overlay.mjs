// Audit WebGL2 UI 覆盖层运行时（自包含单文件浏览器 ES module，零外部 import）。
//
// 在原游戏上方叠一张透明全屏 WebGL2 canvas（pointer-events:none），把原 DOM 的
// 面板背景与文字用 Audit 批渲染器重绘；DOM 文档流与尺寸保持不变，3D canvas、img、
// SVG、video 及渐变描边字原样保留在 DOM 中显示与交互。隐藏 DOM 背景/文字与绘制在
// 同一个同步任务内完成：先撤上一轮全部标记 → 同步读取未污染样式快照 → 绘制 WebGL →
// 同帧末尾打上新的隐藏标记。WebGL2 不可用时 fail-open：不隐藏任何 DOM。

const MODE = 'audit-webgl2-ui-overlay';
const CANVAS_ID = 'audit-ui-canvas';
const TEXT_CANVAS_ID = 'audit-ui-text-canvas';
const BADGE_ID = 'audit-ui-badge';
const STYLE_ID = 'audit-ui-style';
const KEEP_STYLE_ID = 'audit-ui-keep';
const HIDE_STYLE_ID = 'audit-ui-hide';
const SNAP_STYLE_ID = 'audit-ui-snap';
const SNAP_BLOCK_CSS = '*{transition:none!important;animation-play-state:paused!important}';
const OVERLAY_MODULE_URL = (typeof import.meta !== 'undefined' && import.meta.url) ? import.meta.url : '';
const MARK_B = 'data-au-b';
const MARK_T = 'data-au-t';
const MARK_KEEP = 'data-au-keep';
const MARK_MODAL = 'data-au-modal';
const MARK_TOP = 'data-au-top';

export function isFloaterMutationTarget(nodeLike) {
  if (!nodeLike || typeof nodeLike !== 'object') return false;
  const el = nodeLike.nodeType === 1 ? nodeLike : nodeLike.parentElement;
  if (!el || typeof el !== 'object') return false;
  if (el.id === 'floaters') return true;
  if (el.classList && typeof el.classList.contains === 'function' && el.classList.contains('floater')) return true;
  if (typeof el.closest === 'function') {
    try { if (el.closest('.floater')) return true; } catch { /* noop */ }
  }
  return false;
}

export const ACTIVE_FRAME_BUDGET = 90;
export const ANIM_FOLLOW_MAX_FRAMES = 600;

export function hasRunningFiniteAnimations(doc) {
  if (!doc || typeof doc.getAnimations !== 'function') return false;
  let list = null;
  try { list = Array.from(doc.getAnimations({ subtree: true }) || []); } catch {
    try { list = Array.from(doc.getAnimations() || []); } catch { return false; }
  }
  for (const a of list) {
    try {
      if (!a || a.playState === 'finished' || a.playState === 'idle') continue;
      const effect = a.effect;
      if (!effect || typeof effect.getComputedTiming !== 'function') continue;
      const timing = effect.getComputedTiming();
      if (timing && timing.iterations === Infinity) continue;
      return true;
    } catch { /* ignore unreadable animation */ }
  }
  return false;
}

export function shouldRunActiveFrame(opts = {}) {
  if (opts.dirty === true) return true;
  const nowMs = Number(opts.nowMs);
  const activeUntilMs = Number(opts.activeUntilMs);
  if (Number.isFinite(nowMs) && Number.isFinite(activeUntilMs) && nowMs < activeUntilMs) return true;
  const framesLeft = Number(opts.activeFramesRemaining);
  if (Number.isFinite(framesLeft) && framesLeft > 0) return true;
  const animBudget = Number(opts.animFollowFramesRemaining);
  if (opts.hasFiniteAnimations === true && Number.isFinite(animBudget) && animBudget > 0) return true;
  return false;
}

export function computeAttrDiff(prevItems, nextItems) {
  const prev = new Set(prevItems || []);
  const next = new Set(nextItems || []);
  const toRemove = [];
  const toAdd = [];
  for (const el of prev) { if (!next.has(el)) toRemove.push(el); }
  for (const el of next) { if (!prev.has(el)) toAdd.push(el); }
  return { toRemove, toAdd };
}

export function computeBadgeCandidates(size, viewport) {
  const w = Math.max(1, (size && size.width) || 200);
  const h = Math.max(1, (size && size.height) || 22);
  const vw = Math.max(1, (viewport && viewport.width) || 1280);
  const vh = Math.max(1, (viewport && viewport.height) || 800);
  const rx = Math.max(0, vw - w - 8);
  const lx = Math.min(8, Math.max(0, vw - w));
  const by = Math.max(0, vh - h - 4);
  const ty = 8;
  return [
    { corner: 'br', x: rx, y: by, w, h, style: { left: 'auto', right: '8px', top: 'auto', bottom: '4px' } },
    { corner: 'bl', x: lx, y: by, w, h, style: { left: '8px', right: 'auto', top: 'auto', bottom: '4px' } },
    { corner: 'tr', x: rx, y: ty, w, h, style: { left: 'auto', right: '8px', top: '8px', bottom: 'auto' } },
    { corner: 'tl', x: lx, y: ty, w, h, style: { left: '8px', right: 'auto', top: '8px', bottom: 'auto' } },
  ];
}

export function pickBadgePlacement(size, viewport, obstacles) {
  const cands = computeBadgeCandidates(size, viewport);
  let best = null;
  let bestScore = Infinity;
  for (const c of cands) {
    let area = 0;
    for (const r of obstacles || []) {
      if (!r) continue;
      const rx = Array.isArray(r) ? r[0] : r.x;
      const ry = Array.isArray(r) ? r[1] : r.y;
      const rw = Array.isArray(r) ? (r[2] !== undefined ? r[2] : r.width) : r.w !== undefined ? r.w : r.width;
      const rh = Array.isArray(r) ? (r[3] !== undefined ? r[3] : r.height) : r.h !== undefined ? r.h : r.height;
      if (!(rw > 0 && rh > 0)) continue;
      const iw = Math.min(c.x + c.w, rx + rw) - Math.max(c.x, rx);
      const ih = Math.min(c.y + c.h, ry + rh) - Math.max(c.y, ry);
      if (iw > 0 && ih > 0) area += iw * ih;
    }
    if (area < bestScore) {
      bestScore = area;
      best = Object.assign({}, c, { overlapArea: area });
    }
  }
  return best || Object.assign({}, cands[0], { overlapArea: 0 });
}

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'TITLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'BASE']);
const RETAINED_TAGS = new Set(['IMG', 'SVG', 'CANVAS', 'VIDEO', 'INPUT', 'TEXTAREA', 'SELECT', 'IFRAME', 'OBJECT', 'EMBED', 'AUDIO']);
const TEXT_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'NOSCRIPT', 'TEMPLATE', 'TITLE']);

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

const NAMED_COLORS = {
  black: [0, 0, 0, 1], white: [255, 255, 255, 1], red: [255, 0, 0, 1], green: [0, 128, 0, 1],
  blue: [0, 0, 255, 1], yellow: [255, 255, 0, 1], cyan: [0, 255, 255, 1], aqua: [0, 255, 255, 1],
  magenta: [255, 0, 255, 1], fuchsia: [255, 0, 255, 1], orange: [255, 165, 0, 1], purple: [128, 0, 128, 1],
  gray: [128, 128, 128, 1], grey: [128, 128, 128, 1], silver: [192, 192, 192, 1], gold: [255, 215, 0, 1],
  pink: [255, 192, 203, 1], lime: [0, 255, 0, 1], maroon: [128, 0, 0, 1], navy: [0, 0, 128, 1],
  olive: [128, 128, 0, 1], teal: [0, 128, 128, 1], transparent: [0, 0, 0, 0], currentcolor: null,
};

function hslToRgb(h, s, l) {
  const hue = (((h % 360) + 360) % 360) / 360;
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return [clamp01(f(hue + 1 / 3)) * 255, clamp01(f(hue)) * 255, clamp01(f(hue - 1 / 3)) * 255];
}

// 解析 CSS 颜色为 [r,g,b,a]（0..1 直 alpha）；不支持返回 null。
export function parseColor(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim().toLowerCase();
  if (!s) return null;
  if (s === 'transparent') return [0, 0, 0, 0];
  if (Object.prototype.hasOwnProperty.call(NAMED_COLORS, s)) {
    const c = NAMED_COLORS[s];
    return c ? [c[0] / 255, c[1] / 255, c[2] / 255, c[3]] : null;
  }
  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/);
  if (hex) {
    const h = hex[1];
    if (h.length === 3 || h.length === 4) {
      const r = parseInt(h[0] + h[0], 16); const g = parseInt(h[1] + h[1], 16); const b = parseInt(h[2] + h[2], 16);
      const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
      return [r / 255, g / 255, b / 255, a];
    }
    const r = parseInt(h.slice(0, 2), 16); const g = parseInt(h.slice(2, 4), 16); const b = parseInt(h.slice(4, 6), 16);
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    return [r / 255, g / 255, b / 255, a];
  }
  const cs = s.match(/^color\(\s*srgb\s+([^)]+)\)$/i);
  if (cs) {
    const parts = cs[1].replace('/', ' ').trim().split(/\s+/);
    if (parts.length >= 3) {
      const num = (p, scale) => (p.endsWith('%') ? parseFloat(p) / 100 * scale : parseFloat(p));
      const r = num(parts[0], 1); const g = num(parts[1], 1); const b = num(parts[2], 1);
      const a = parts.length >= 4 ? num(parts[3], 1) : 1;
      if ([r, g, b, a].every((v) => Number.isFinite(v))) return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
    }
    return null;
  }
  const fn = s.match(/^(rgba?|hsla?)\(([^)]*)\)$/);
  if (fn) {
    const inner = fn[2].replace('/', ',');
    const parts = inner.split(/[\s,]+/).filter(Boolean);
    if (parts.length >= 3) {
      const alphaOf = (p) => (p.endsWith('%') ? parseFloat(p) / 100 : parseFloat(p));
      let r; let g; let b;
      if (fn[1].startsWith('hsl')) {
        const hue = parseFloat(parts[0]);
        const sat = parts[1].endsWith('%') ? parseFloat(parts[1]) / 100 : parseFloat(parts[1]);
        const lit = parts[2].endsWith('%') ? parseFloat(parts[2]) / 100 : parseFloat(parts[2]);
        const rgb = hslToRgb(hue, sat, lit);
        r = rgb[0] / 255; g = rgb[1] / 255; b = rgb[2] / 255;
      } else {
        const chan = (p) => (p.endsWith('%') ? parseFloat(p) / 100 : parseFloat(p) / 255);
        r = chan(parts[0]); g = chan(parts[1]); b = chan(parts[2]);
      }
      const a = parts.length >= 4 ? alphaOf(parts[3]) : 1;
      if ([r, g, b, a].every((v) => Number.isFinite(v))) return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
    }
  }
  return null;
}

function splitTopLevel(text, sep) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === sep && depth === 0) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim() || out.length) out.push(cur);
  return out;
}

const GRAD_DIRS = {
  'to top': 0, 'to right': 90, 'to bottom': 180, 'to left': 270,
  'to top right': 45, 'to right top': 45, 'to bottom right': 135, 'to right bottom': 135,
  'to bottom left': 225, 'to left bottom': 225, 'to top left': 315, 'to left top': 315,
};

function parseStopColorToken(stopText) {
  const s = stopText.trim();
  const fn = s.match(/^(rgba?\([^)]*\)|hsla?\([^)]*\)|color\([^)]*\))/i);
  if (fn) return { color: parseColor(fn[1]), rest: s.slice(fn[1].length) };
  const hex = s.match(/^(#[0-9a-f]{3,8})\b/i);
  if (hex) return { color: parseColor(hex[1]), rest: s.slice(hex[1].length) };
  const word = s.match(/^([a-z]+)/i);
  if (word) return { color: parseColor(word[1]), rest: s.slice(word[1].length) };
  return { color: null, rest: s };
}

// 解析 linear-gradient(...) 为 {angleDeg, stops:[{color,pos,posPx}]}。
export function parseLinearGradient(value) {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^linear-gradient\(([\s\S]*)\)$/i);
  if (!m) return null;
  const parts = splitTopLevel(m[1], ',').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  let angleDeg = 180;
  let startIdx = 0;
  const first = parts[0].toLowerCase().replace(/\s+/g, ' ');
  const dirMatch = GRAD_DIRS[first];
  const angMatch = first.match(/^(-?[\d.]+)(deg|rad|grad|turn)$/);
  if (dirMatch !== undefined) {
    angleDeg = dirMatch;
    startIdx = 1;
  } else if (angMatch) {
    const v = parseFloat(angMatch[1]);
    if (angMatch[2] === 'rad') angleDeg = (v * 180) / Math.PI;
    else if (angMatch[2] === 'grad') angleDeg = v * 0.9;
    else if (angMatch[2] === 'turn') angleDeg = v * 360;
    else angleDeg = v;
    startIdx = 1;
  }
  const stops = [];
  for (let i = startIdx; i < parts.length; i += 1) {
    const parsed = parseStopColorToken(parts[i]);
    if (!parsed.color) continue;
    const posMatch = parsed.rest.trim().match(/^(-?[\d.]+)(%|px)?/);
    if (!posMatch) {
      stops.push({ color: parsed.color, pos: null, posPx: null });
      continue;
    }
    const pv = parseFloat(posMatch[1]);
    if (posMatch[2] === 'px') stops.push({ color: parsed.color, pos: null, posPx: pv });
    else if (posMatch[2] === '%') stops.push({ color: parsed.color, pos: pv / 100, posPx: null });
    else stops.push({ color: parsed.color, pos: pv <= 1 ? pv : pv / 100, posPx: null });
  }
  if (!stops.length) return null;
  const pos = stops.map((s) => (s.posPx === null || s.posPx === undefined ? s.pos : null));
  if (pos[0] === null) pos[0] = 0;
  if (pos[pos.length - 1] === null) pos[pos.length - 1] = 1;
  for (let i = 1; i < pos.length; i += 1) {
    if (pos[i] !== null) continue;
    let j = i;
    while (j < pos.length && pos[j] === null) j += 1;
    const p0 = pos[i - 1];
    const p1 = pos[j] !== null ? pos[j] : 1;
    for (let k = i; k < j; k += 1) pos[k] = p0 + ((p1 - p0) * (k - i + 1)) / (j - i + 1);
    i = j;
  }
  stops.forEach((s, i) => { if (s.posPx === null || s.posPx === undefined) s.pos = pos[i]; });
  return { angleDeg: ((angleDeg % 360) + 360) % 360, stops };
}

export function parseRadialGradient(value) {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^radial-gradient\(([\s\S]*)\)$/i);
  if (!m) return null;
  const parts = splitTopLevel(m[1], ',').map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return null;
  let cx = 0.5; let cy = 0.5; let cxPx = null; let cyPx = null;
  let rx = null; let ry = null; let shape = 'ellipse';
  let startIdx = 0;
  const first = parts[0];
  const firstColor = parseStopColorToken(first).color;
  if (!firstColor) {
    startIdx = 1;
    const atMatch = first.match(/\bat\b/i);
    let shapePart = first;
    let posPart = '';
    if (atMatch) {
      shapePart = first.slice(0, atMatch.index).trim();
      posPart = first.slice(atMatch.index + atMatch[0].length).trim();
    }
    if (/circle/i.test(shapePart)) shape = 'circle';
    if (posPart) {
      const toks = posPart.split(/\s+/);
      const parsePos = (t) => {
        if (t.endsWith('%')) return { frac: parseFloat(t) / 100, px: null };
        const v = parseFloat(t);
        return Number.isFinite(v) ? { frac: null, px: v } : null;
      };
      const px = parsePos(toks[0]); const py = parsePos(toks[1] || toks[0]);
      if (px && px.frac !== null) cx = px.frac; else if (px) cxPx = px.px;
      if (py && py.frac !== null) cy = py.frac; else if (py) cyPx = py.px;
    }
    const sizeToks = shapePart.replace(/\b(circle|ellipse|closest-side|closest-corner|farthest-side|farthest-corner)\b/gi, ' ').trim().split(/\s+/).filter(Boolean);
    if (sizeToks.length >= 2) {
      rx = { kind: 'size', v: sizeToks[0] };
      ry = { kind: 'size', v: sizeToks[1] };
    } else if (sizeToks.length === 1) {
      rx = { kind: 'size', v: sizeToks[0] };
      ry = { kind: 'size', v: sizeToks[0] };
    }
  }
  const stops = [];
  for (let i = startIdx; i < parts.length; i += 1) {
    const parsed = parseStopColorToken(parts[i]);
    if (!parsed.color) return null;
    const posMatch = parsed.rest.trim().match(/^(-?[\d.]+)(%|px)?/);
    if (!posMatch) stops.push({ color: parsed.color, pos: null, posPx: null });
    else if (posMatch[2] === 'px') stops.push({ color: parsed.color, pos: null, posPx: parseFloat(posMatch[1]) });
    else if (posMatch[2] === '%') stops.push({ color: parsed.color, pos: parseFloat(posMatch[1]) / 100, posPx: null });
    else { const pv = parseFloat(posMatch[1]); stops.push({ color: parsed.color, pos: pv <= 1 ? pv : pv / 100, posPx: null }); }
  }
  if (!stops.length) return null;
  const pos = stops.map((st) => (st.posPx === null || st.posPx === undefined ? st.pos : null));
  if (pos[0] === null) pos[0] = 0;
  if (pos[pos.length - 1] === null) pos[pos.length - 1] = 1;
  for (let i = 1; i < pos.length; i += 1) {
    if (pos[i] !== null) continue;
    let j = i;
    while (j < pos.length && pos[j] === null) j += 1;
    const p0 = pos[i - 1]; const p1 = pos[j] !== null ? pos[j] : 1;
    for (let k = i; k < j; k += 1) pos[k] = p0 + ((p1 - p0) * (k - i + 1)) / (j - i + 1);
    i = j;
  }
  stops.forEach((st, i) => { if (st.posPx === null || st.posPx === undefined) st.pos = pos[i]; });
  return { cx, cy, cxPx, cyPx, rx, ry, shape, stops };
}

// 解析多层 backgroundImage（按顶层逗号切分，layers[0] 为 CSS 最上层）。
export function parseBackgroundLayers(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().toLowerCase() === 'none') {
    return { layers: [], linear: [], radial: [], unsupported: [], allSupported: false };
  }
  const rawLayers = splitTopLevel(value, ',').map((x) => x.trim()).filter(Boolean);
  const layers = [];
  const linear = [];
  const radial = [];
  const unsupported = [];
  for (const raw of rawLayers) {
    const low = raw.toLowerCase();
    if (low === 'none') continue;
    if (low.startsWith('linear-gradient(')) {
      const g = parseLinearGradient(raw);
      if (g) { const l = { kind: 'linear', grad: g }; layers.push(l); linear.push(g); }
      else unsupported.push(raw);
    } else if (low.startsWith('radial-gradient(')) {
      const g = parseRadialGradient(raw);
      if (g) { const l = { kind: 'radial', grad: g }; layers.push(l); radial.push(g); }
      else unsupported.push(raw);
    } else {
      unsupported.push(raw);
    }
  }
  return { layers, linear, radial, unsupported, allSupported: unsupported.length === 0 && layers.length > 0 };
}

function resolvedStopPositions(grad, lenPx) {
  const stops = grad.stops;
  const len = Math.max(1, lenPx || 1);
  const pos = stops.map((s) => {
    if (s.pos !== null && s.pos !== undefined) return s.pos;
    if (s.posPx !== null && s.posPx !== undefined) return s.posPx / len;
    return null;
  });
  if (pos[0] === null) pos[0] = 0;
  if (pos[pos.length - 1] === null) pos[pos.length - 1] = 1;
  let i = 0;
  while (i < pos.length) {
    if (pos[i] !== null) { i += 1; continue; }
    let j = i;
    while (j < pos.length && pos[j] === null) j += 1;
    const p0 = pos[i - 1];
    const p1 = pos[j] !== null ? pos[j] : 1;
    const span = j - i + 1;
    for (let k = i; k < j; k += 1) pos[k] = p0 + ((p1 - p0) * (k - i + 1)) / span;
    i = j;
  }
  for (let k = 1; k < pos.length; k += 1) {
    if (pos[k] < pos[k - 1]) pos[k] = pos[k - 1];
  }
  return pos;
}

function gradientColorAt(grad, t, lenPx) {
  const stops = grad.stops;
  const pos = resolvedStopPositions(grad, lenPx);
  const tt = clamp01(t);
  if (tt <= pos[0]) return stops[0].color.slice();
  const lastIdx = stops.length - 1;
  if (tt >= pos[lastIdx]) return stops[lastIdx].color.slice();
  for (let i = 1; i < stops.length; i += 1) {
    if (tt <= pos[i]) {
      const f = clamp01((tt - pos[i - 1]) / Math.max(1e-6, pos[i] - pos[i - 1]));
      const pa = stops[i - 1].color; const pb = stops[i].color;
      const alpha = pa[3] + (pb[3] - pa[3]) * f;
      if (alpha < 1e-4) return [0, 0, 0, 0];
      const r = (pa[0] * pa[3] + (pb[0] * pb[3] - pa[0] * pa[3]) * f) / alpha;
      const g = (pa[1] * pa[3] + (pb[1] * pb[3] - pa[1] * pa[3]) * f) / alpha;
      const bch = (pa[2] * pa[3] + (pb[2] * pb[3] - pa[2] * pa[3]) * f) / alpha;
      return [clamp01(r), clamp01(g), clamp01(bch), clamp01(alpha)];
    }
  }
  return stops[lastIdx].color.slice();
}

const VS_COMMON = [
  'precision mediump float;',
  'uniform vec2 uViewport;',
  'attribute vec2 aPos;',
  'attribute vec2 aLocal;',
  'attribute vec4 aColor;',
  'attribute vec3 aBox;', // box: (w, h, radius)；text: (0,0,0)
  'varying vec2 vLocal;',
  'varying vec4 vColor;',
  'varying vec3 vBox;',
  'void main(){',
  '  vLocal = aLocal;',
  '  vColor = aColor;',
  '  vBox = aBox;',
  '  vec2 clip = vec2(aPos.x / uViewport.x * 2.0 - 1.0, 1.0 - aPos.y / uViewport.y * 2.0);',
  '  gl_Position = vec4(clip, 0.0, 1.0);',
  '}',
].join('\n');

const BOX_FS_SRC = [
  'precision mediump float;',
  'varying vec2 vLocal;',
  'varying vec4 vColor;',
  'varying vec3 vBox;',
  'void main(){',
  '  vec2 halfSize = vBox.xy * 0.5;',
  '  float r = clamp(vBox.z, 0.0, min(halfSize.x, halfSize.y));',
  '  vec2 q = abs(vLocal - halfSize) - (halfSize - vec2(r));',
  '  float d = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;',
  '  float cov = clamp(0.5 - d, 0.0, 1.0);',
  '  float a = vColor.a * cov;',
  '  gl_FragColor = vec4(vColor.rgb * a, a);',
  '}',
].join('\n');

const RADIAL_FS_SRC = [
  'precision mediump float;',
  'varying vec2 vLocal;',
  'varying vec4 vColor;',
  'varying vec3 vBox;',
  'uniform vec2 uCenter;',
  'uniform vec2 uRadii;',
  'uniform int uStopCount;',
  'uniform float uStopPos[8];',
  'uniform float uStopPx[8];',
  'uniform vec4 uStopCol[8];',
  'void main(){',
  '  vec2 halfSize = vBox.xy * 0.5;',
  '  float r = clamp(vBox.z, 0.0, min(halfSize.x, halfSize.y));',
  '  vec2 q = abs(vLocal - halfSize) - (halfSize - vec2(r));',
  '  float d = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;',
  '  float cov = clamp(0.5 - d, 0.0, 1.0);',
  '  vec2 delta = vLocal - uCenter;',
  '  vec2 nd = delta / max(uRadii, vec2(0.5));',
  '  float t = length(nd);',
  '  float rayLen = t > 0.00001 ? (length(delta) / t) : max(uRadii.x, uRadii.y);',
  '  vec4 col = uStopCol[0];',
  '  if (uStopCount > 1) {',
  '    float p0 = uStopPx[0] >= 0.0 ? (uStopPx[0] / rayLen) : uStopPos[0];',
  '    if (t <= p0) { col = uStopCol[0]; }',
  '    else {',
  '      bool done = false;',
  '      for (int i = 1; i < 8; i++) {',
  '        if (i >= uStopCount || done) continue;',
  '        float prev = uStopPx[i-1] >= 0.0 ? (uStopPx[i-1] / rayLen) : uStopPos[i-1];',
  '        float cur = uStopPx[i] >= 0.0 ? (uStopPx[i] / rayLen) : uStopPos[i];',
  '        if (t <= cur || i == uStopCount - 1) {',
  '          float f = clamp((t - prev) / max(0.000001, cur - prev), 0.0, 1.0);',
  '          vec4 a = uStopCol[i-1];',
  '          vec4 b = uStopCol[i];',
  '          float al = a.a + (b.a - a.a) * f;',
  '          if (al < 0.0001) { col = vec4(0.0); }',
  '          else {',
  '            vec3 rgb = (a.rgb * a.a + (b.rgb * b.a - a.rgb * a.a) * f) / al;',
  '            col = vec4(rgb, al);',
  '          }',
  '          done = true;',
  '        }',
  '      }',
  '    }',
  '  }',
  '  float a = col.a * cov;',
  '  gl_FragColor = vec4(col.rgb * a, a);',
  '}',
].join('\n');

const TEX_FS_SRC = [
  'precision mediump float;',
  'uniform sampler2D uTex;',
  'varying vec2 vLocal;',
  'varying vec4 vColor;',
  'void main(){',
  '  vec4 tex = texture2D(uTex, vLocal);',
  '  float a = tex.a * vColor.a;',
  '  gl_FragColor = vec4(vColor.rgb * a, a);',
  '}',
].join('\n');

function compileProgram(gl, fragSrc) {
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, VS_COMMON);
  gl.compileShader(vs);
  if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
    throw new Error('顶点着色器编译失败：' + gl.getShaderInfoLog(vs));
  }
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs, fragSrc);
  gl.compileShader(fs);
  if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
    throw new Error('片元着色器编译失败：' + gl.getShaderInfoLog(fs));
  }
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error('着色器链接失败：' + gl.getProgramInfoLog(prog));
  }
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  return prog;
}

function getLocs(gl, prog) {
  return {
    pos: gl.getAttribLocation(prog, 'aPos'),
    local: gl.getAttribLocation(prog, 'aLocal'),
    color: gl.getAttribLocation(prog, 'aColor'),
    box: gl.getAttribLocation(prog, 'aBox'),
    viewport: gl.getUniformLocation(prog, 'uViewport'),
    tex: gl.getUniformLocation(prog, 'uTex'),
  };
}

function createBuffer(gl) {
  return gl.createBuffer();
}

// ---------------------------------------------------------------------------
// 字形图集：shelf 装箱多页 2D canvas 纹理，按字体键 + 字符缓存。
// 默认 UNPACK_FLIP_Y_WEBGL=false：canvas 顶行对应纹理 v=0，屏幕顶顶点配 v0 即可。
// ---------------------------------------------------------------------------

const ATLAS_W = 2048;
const ATLAS_H = 2048;
const GLYPH_PAD = 4;

class GlyphAtlas {
  constructor(gl, dpr) {
    this.gl = gl;
    this.dpr = dpr;
    this.pages = [];
    this.cache = new Map();
    this.measureCtx = document.createElement('canvas').getContext('2d');
    this.dirtyPages = new Set();
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  }

  ensurePage() {
    const page = {
      canvas: document.createElement('canvas'),
      ctx: null,
      tex: null,
      shelfY: 0,
      shelfX: 0,
      shelfH: 0,
    };
    page.canvas.width = ATLAS_W;
    page.canvas.height = ATLAS_H;
    page.ctx = page.canvas.getContext('2d');
    page.ctx.textAlign = 'left';
    page.ctx.textBaseline = 'alphabetic';
    page.tex = this.gl.createTexture();
    this.gl.bindTexture(this.gl.TEXTURE_2D, page.tex);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MIN_FILTER, this.gl.LINEAR);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MAG_FILTER, this.gl.LINEAR);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_S, this.gl.CLAMP_TO_EDGE);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_T, this.gl.CLAMP_TO_EDGE);
    this.gl.texImage2D(this.gl.TEXTURE_2D, 0, this.gl.RGBA, this.gl.RGBA, this.gl.UNSIGNED_BYTE, page.canvas);
    this.pages.push(page);
    return page;
  }

  glyph(fontKey, ch, fontCss, fontPxCss) {
    const key = fontKey + '|' + ch;
    const hit = this.cache.get(key);
    if (hit) return hit;

    const dpr = this.dpr;
    const fontPx = Math.max(6, fontPxCss * dpr);
    this.measureCtx.font = fontCss(fontPx);
    this.measureCtx.textAlign = 'left';
    const metrics = this.measureCtx.measureText(ch);
    const advanceCss = metrics.width / dpr;
    const overhang = Math.max(0, Number(metrics.actualBoundingBoxRight) || 0) - metrics.width;
    const leftOver = Math.max(0, -(Number(metrics.actualBoundingBoxLeft) || 0));
    const cellW = Math.ceil(Math.max(1, metrics.width) + Math.max(fontPx * 0.2, overhang) + leftOver) + GLYPH_PAD * 2;
    const cellH = Math.ceil(fontPx * 1.5);
    const baselineInCell = Math.round(fontPx * 1.15);
    if (cellW > ATLAS_W) return null;

    let page = this.pages[this.pages.length - 1];
    if (!page) page = this.ensurePage();
    if (page.shelfX + cellW > ATLAS_W) {
      page.shelfY += page.shelfH;
      page.shelfX = 0;
      page.shelfH = 0;
    }
    if (page.shelfY + cellH > ATLAS_H) page = this.ensurePage();

    page.shelfH = Math.max(page.shelfH, cellH);
    const x = page.shelfX;
    const y = page.shelfY;
    page.shelfX += cellW;

    const pctx = page.ctx;
    pctx.font = fontCss(fontPx);
    pctx.textAlign = 'left';
    pctx.textBaseline = 'alphabetic';
    pctx.fillStyle = '#ffffff';
    pctx.fillText(ch, x + GLYPH_PAD, y + baselineInCell);
    this.dirtyPages.add(page);

    const glyph = {
      page,
      u0: x / ATLAS_W,
      v0: y / ATLAS_H,
      u1: (x + cellW) / ATLAS_W,
      v1: (y + cellH) / ATLAS_H,
      cellWcss: cellW / dpr,
      cellHcss: cellH / dpr,
      baselineCss: baselineInCell / dpr,
      padCss: GLYPH_PAD / dpr + leftOver / dpr,
      advanceCss,
    };
    this.cache.set(key, glyph);
    return glyph;
  }

  flush() {
    if (!this.dirtyPages.size) return;
    const gl = this.gl;
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    for (const page of this.dirtyPages) {
      gl.bindTexture(gl.TEXTURE_2D, page.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, page.canvas);
    }
    this.dirtyPages.clear();
  }

  measure(fontCss, fontPxCss, text) {
    this.measureCtx.font = fontCss(Math.max(1, fontPxCss));
    this.measureCtx.textAlign = 'left';
    return this.measureCtx.measureText(text).width;
  }
}

// ---------------------------------------------------------------------------
// 样式快照与分类（返回普通对象，绝不保留 live CSSStyleDeclaration）
// ---------------------------------------------------------------------------

function parsePx(v, fallback) {
  const n = parseFloat(v || '');
  return Number.isFinite(n) ? n : fallback;
}

function snapshotStyle(cs) {
  return {
    color: cs.color || '',
    backgroundColor: cs.backgroundColor || '',
    backgroundImage: cs.backgroundImage || '',
    backgroundClip: cs.backgroundClip || '',
    webkitBackgroundClip: cs.webkitBackgroundClip || '',
    webkitTextStrokeWidth: cs.webkitTextStrokeWidth || '0px',
    fontStyle: cs.fontStyle || 'normal',
    fontWeight: cs.fontWeight || '400',
    fontSize: cs.fontSize || '16px',
    fontFamily: cs.fontFamily || 'sans-serif',
    letterSpacing: cs.letterSpacing || '0px',
    textTransform: cs.textTransform || 'none',
    textShadow: cs.textShadow || 'none',
    textAlign: cs.textAlign || 'left',
    lineHeight: cs.lineHeight || 'normal',
    opacity: parsePx(cs.opacity, 1),
    position: cs.position || 'static',
    zIndex: cs.zIndex || 'auto',
    transform: cs.transform || 'none',
    rotate: cs.rotate || 'none',
    clipPath: cs.clipPath || 'none',
    backdropFilter: cs.backdropFilter || cs.webkitBackdropFilter || 'none',
    boxShadow: cs.boxShadow || 'none',
    bLeft: parsePx(cs.borderLeftWidth, 0),
    bTop: parsePx(cs.borderTopWidth, 0),
    bRight: parsePx(cs.borderRightWidth, 0),
    bBottom: parsePx(cs.borderBottomWidth, 0),
    display: cs.display || 'block',
    visibility: cs.visibility || 'visible',
    borderTopLeftRadius: cs.borderTopLeftRadius || '0px',
    borderTopRightRadius: cs.borderTopRightRadius || '0px',
    borderBottomRightRadius: cs.borderBottomRightRadius || '0px',
    borderBottomLeftRadius: cs.borderBottomLeftRadius || '0px',
  };
}

function isSkippedSubtree(el, doc) {
  if (!el || el.nodeType !== 1) return true;
  const tag = el.tagName || '';
  if (SKIP_TAGS.has(tag)) return true;
  if (el.id === CANVAS_ID || el.id === TEXT_CANVAS_ID || el.id === BADGE_ID || el.id === STYLE_ID || el.id === KEEP_STYLE_ID || el.id === HIDE_STYLE_ID || el.id === SNAP_STYLE_ID) return true;
  if (el.closest && (el.closest('#' + BADGE_ID))) return true;
  void doc;
  return false;
}

function hasVisibleRetainedDescendant(el) {
  if (!el.querySelectorAll) return false;
  const list = el.querySelectorAll('img, svg, canvas, video');
  for (let i = 0; i < list.length; i += 1) {
    const d = list[i];
    if (d.id === CANVAS_ID || d.id === TEXT_CANVAS_ID) continue;
    const cs = d.ownerDocument.defaultView.getComputedStyle(d);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden') continue;
    const r = d.getBoundingClientRect();
    if (r.width >= 1 && r.height >= 1) return true;
  }
  return false;
}

function cornerRadius(styles, rect) {
  const vals = [
    parsePx(styles.borderTopLeftRadius, 0),
    parsePx(styles.borderTopRightRadius, 0),
    parsePx(styles.borderBottomRightRadius, 0),
    parsePx(styles.borderBottomLeftRadius, 0),
  ].filter((v) => v > 0);
  if (!vals.length) return 0;
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  return Math.min(avg, rect.width / 2, rect.height / 2);
}

function gradientDirection(angleDeg, w, h) {
  const rad = (angleDeg * Math.PI) / 180;
  const dx = Math.sin(rad);
  const dy = -Math.cos(rad);
  const len = Math.abs(w * dx) + Math.abs(h * dy);
  if (len <= 1e-6) return { dx: 0, dy: 1, len: 1 };
  return { dx, dy, len };
}

function hasNativeText(styles) {
  if (styles.backgroundClip === 'text' || styles.webkitBackgroundClip === 'text') return true;
  return parsePx(styles.webkitTextStrokeWidth, 0) > 0;
}

export function applyTextTransform(text, tt) {
  const s = typeof text === 'string' ? text : '';
  const mode = String(tt || 'none').toLowerCase();
  if (mode === 'uppercase') return s.toUpperCase();
  if (mode === 'lowercase') return s.toLowerCase();
  return s;
}

export function hasBlurredTextShadow(textShadowStr) {
  if (typeof textShadowStr !== 'string' || !textShadowStr.trim() || textShadowStr.trim().toLowerCase() === 'none') return false;
  for (const raw of splitTopLevel(textShadowStr, ',')) {
    const layer = raw.trim();
    if (!layer || layer === 'none') continue;
    const colorMatch = layer.match(/rgba?\([^)]*\)|hsla?\([^)]*\)|color\([^)]*\)|#[0-9a-f]{3,8}\b/i);
    const color = colorMatch ? parseColor(colorMatch[0]) : null;
    if (color && color[3] <= 0.02) continue;
    const rest = layer.replace(/rgba?\([^)]*\)|hsla?\([^)]*\)|color\([^)]*\)|#[0-9a-f]{3,8}\b/gi, ' ');
    const lens = rest.trim().split(/\s+/).map((s) => parseFloat(s)).filter((v) => Number.isFinite(v));
    const blur = lens.length > 2 ? lens[2] : 0;
    if (blur > 0.5) return true;
  }
  return false;
}

export function hasVisibleTextShadow(textShadowStr) {
  if (typeof textShadowStr !== 'string') return false;
  const s = textShadowStr.trim();
  if (!s || s.toLowerCase() === 'none') return false;
  for (const raw of splitTopLevel(s, ',')) {
    const layer = raw.trim();
    if (!layer || layer.toLowerCase() === 'none') continue;
    const colorMatch = layer.match(/rgba?\([^)]*\)|hsla?\([^)]*\)|color\([^)]*\)|#[0-9a-f]{3,8}\b/i);
    const color = colorMatch ? parseColor(colorMatch[0]) : parseColor(layer.split(/\s+/)[0]);
    if (color ? color[3] > 0.02 : !/^(transparent)$/i.test(layer.split(/\s+/)[0])) return true;
  }
  return false;
}

export function shouldKeepTextNativeUnderScrim(input) {
  const d = input || {};
  if (!d.underScrim) return false;
  if (Number.isFinite(d.fontPx) && d.fontPx >= 40) return true;
  return Boolean(d.hasShadow);
}

function isTextUnderScrimRect(el, textNode, modals, view) {
  if (!Array.isArray(modals) || !modals.length || !el) return false;
  for (const m of modals) {
    if (m === el || (m.contains && m.contains(el))) return false;
  }
  let r = null;
  try {
    const range = view.document.createRange();
    range.selectNodeContents(textNode || el);
    r = range.getBoundingClientRect();
  } catch { r = null; }
  if (!r || !(r.width > 0) || !(r.height > 0)) {
    if (!el.getBoundingClientRect) return false;
    r = el.getBoundingClientRect();
  }
  if (!r || !(r.width > 0) || !(r.height > 0)) return false;
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  for (const m of modals) {
    if (!m.getBoundingClientRect) continue;
    let cs = null;
    try { cs = view.getComputedStyle(m); } catch { cs = null; }
    const bf = cs ? (cs.backdropFilter || cs.webkitBackdropFilter || 'none') : 'none';
    const bg = cs ? parseColor(cs.backgroundColor || '') : null;
    if ((!bf || bf === 'none') && !(bg && bg[3] >= 0.3)) continue;
    const mr = m.getBoundingClientRect();
    if (cx >= mr.left && cx <= mr.right && cy >= mr.top && cy <= mr.bottom) return true;
  }
  return false;
}

export function isPureTranslationMatrix(tf) {
  if (typeof tf !== 'string' || !tf || tf === 'none') return false;
  if (/^matrix\(\s*1\s*,\s*0\s*,\s*0\s*,\s*1\s*,\s*-?[\d.e]+(?:e[+-]?\d+)?\s*,\s*-?[\d.e]+(?:e[+-]?\d+)?\s*\)$/i.test(tf)) return true;
  return /^matrix3d\(\s*1\s*,\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*,\s*1\s*,\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*,\s*1\s*,\s*0\s*,\s*-?[\d.e]+\s*,\s*-?[\d.e]+\s*,\s*-?[\d.e]+\s*,\s*1\s*\)$/i.test(tf);
}

export function shouldUseNativeTextLayout(info) {
  const d = info || {};
  if (d.hasTransform) return true;
  if (d.blurredShadow) return true;
  if (d.multiLine && d.hasChildElements) return true;
  if (d.multiLine) return true;
  if ((d.letterSpacingPx || 0) >= 2 && (d.textChildCount >= 2 || d.hasElementChildren)) return true;
  return false;
}

function effectiveNonTranslationTransform(el, view, styles, cache) {
  if (cache.has(el)) return cache.get(el);
  let cur = el;
  let result = false;
  while (cur && cur.nodeType === 1) {
    let cs = null;
    if (cur === el && styles) cs = styles;
    else {
      try { cs = snapshotStyle(view.getComputedStyle(cur)); } catch { cs = null; }
    }
    if (cs) {
      const tf = cs.transform || 'none';
      const rot = cs.rotate || 'none';
      if (rot && rot !== 'none') { result = true; break; }
      if (tf !== 'none') { result = !isPureTranslationMatrix(tf); break; }
    }
    if (cur === el || cur === el.ownerDocument?.documentElement) break;
    cur = cur.parentElement;
  }
  if (cache) cache.set(el, result);
  return result;
}

function isBackdrop(styles) {
  const bf = styles.backdropFilter || '';
  return !!bf && bf !== 'none';
}

export function paddingBoxRect(rect, borders) {
  const x = Number(rect && rect[0]) || 0;
  const y = Number(rect && rect[1]) || 0;
  const w = Number(rect && rect[2]) || 0;
  const h = Number(rect && rect[3]) || 0;
  const b = borders || {};
  const l = Math.max(0, Number(b.left) || 0);
  const t = Math.max(0, Number(b.top) || 0);
  const r = Math.max(0, Number(b.right) || 0);
  const bt = Math.max(0, Number(b.bottom) || 0);
  const nw = w - l - r;
  const nh = h - t - bt;
  return [x + l, y + t, nw >= 0.5 ? nw : Math.max(0, w * 0.5), nh >= 0.5 ? nh : Math.max(0, h * 0.5)];
}

export function hasVisibleBoxShadow(boxShadowStr) {
  if (typeof boxShadowStr !== 'string' || !boxShadowStr.trim() || boxShadowStr.trim() === 'none') return false;
  const layers = splitTopLevel(boxShadowStr, ',');
  for (const raw of layers) {
    const layer = raw.trim();
    if (!layer || layer === 'none') continue;
    const colorMatch = layer.match(/rgba?\([^)]*\)|hsla?\([^)]*\)|color\([^)]*\)|#[0-9a-f]{3,8}\b/i);
    if (colorMatch) {
      const c = parseColor(colorMatch[0]);
      if (c && c[3] > 0.02) return true;
      continue;
    }
    const words = layer.split(/\s+/).filter((w) => w && w.toLowerCase() !== 'inset' && !/^-?[\d.]+(px|em|rem|%)?$/i.test(w));
    if (!words.length) return true;
    for (const w of words) {
      if (w.toLowerCase() === 'transparent') continue;
      const c = parseColor(w);
      if (!c || c[3] > 0.02) return true;
    }
  }
  return false;
}

export function isVisiblePseudoStyle(pcs) {
  if (!pcs || typeof pcs !== 'object') return false;
  const content = String(pcs.content || '').trim();
  if (!content || content === 'none' || content === 'normal') return false;
  const bg = parseColor(pcs.backgroundColor || '');
  const hasBg = !!(bg && bg[3] > 0.02);
  const bgi = pcs.backgroundImage || 'none';
  const hasImg = !!(bgi && bgi !== 'none');
  const hasBorder = parsePx(pcs.borderTopWidth, 0) > 0 || parsePx(pcs.borderLeftWidth, 0) > 0 || parsePx(pcs.borderBottomWidth, 0) > 0;
  return hasBg || hasImg || hasBorder;
}

export function isTextPseudoContent(content) {
  if (typeof content !== 'string') return false;
  const s = content.trim();
  if (!s || s === 'none' || s === 'normal') return false;
  let inner = s;
  const m = s.match(/^(['"])([\s\S]*)\1$/);
  if (m) inner = m[2];
  else if (s.startsWith('"') || s.startsWith("'")) inner = s.slice(1, -1);
  return inner.replace(/\\[0-9a-fA-F]{1,6}\s?/g, 'x').trim().length > 0;
}

function getPseudoStyles(el, view, pseudoCache) {
  if (pseudoCache && pseudoCache.has(el)) return pseudoCache.get(el);
  let out = { visibleBox: false, textContent: false };
  if (el && typeof view.getComputedStyle === 'function') {
    for (const pseudo of ['::before', '::after']) {
      let pcs = null;
      try { pcs = view.getComputedStyle(el, pseudo); } catch { pcs = null; }
      if (!pcs) continue;
      let op = 1;
      try { op = parseFloat(pcs.opacity || '1'); } catch { op = 1; }
      if (Number.isFinite(op) && op <= 0.03) continue;
      if (isVisiblePseudoStyle(pcs)) out.visibleBox = true;
      if (isTextPseudoContent(pcs.content)) out.textContent = true;
    }
  }
  if (pseudoCache) pseudoCache.set(el, out);
  return out;
}

// 把元素分类为盒子（overlay 画背景）或 nativeBg（背景留 DOM，文字仍由 overlay 画）。
function classifyBox(el, styles, rect, view, pseudoCache) {
  if (hasNativeText(styles)) return { kind: 'none' };
  if (isBackdrop(styles)) return { kind: 'nativeBg' };
  const bgColor = parseColor(styles.backgroundColor);
  const hasBgColor = !!(bgColor && bgColor[3] > 0.01);
  const bgImage = styles.backgroundImage || '';
  const hasBgi = !!(bgImage && bgImage !== 'none');
  const hasBorderW = (styles.bLeft || 0) + (styles.bTop || 0) + (styles.bRight || 0) + (styles.bBottom || 0) > 0;
  const needsPseudoCheck = hasBgColor || hasBgi || hasBorderW;
  if (needsPseudoCheck) {
    const ps = getPseudoStyles(el, view, pseudoCache);
    if (ps.visibleBox) return { kind: 'nativeBg' };
  }
  if (hasVisibleBoxShadow(styles.boxShadow)) return { kind: 'nativeBg' };
  if (styles.transform && styles.transform !== 'none' && styles.transform !== 'matrix(1, 0, 0, 1, 0, 0)') {
    const tf = styles.transform;
    if (!/^matrix\(1, 0, 0, 1, [\d.-]+, [\d.-]+\)$/.test(tf)) return { kind: 'nativeBg' };
  }
  void view;
  if (hasVisibleRetainedDescendant(el)) {
    const hasVisibleBg = hasBgColor || hasBgi;
    return { kind: hasVisibleBg ? 'nativeBg' : 'none' };
  }
  if (styles.clipPath && styles.clipPath !== 'none') return { kind: 'nativeBg' };
  const fills = [];
  if (hasBgColor) fills.push({ kind: 'color', color: bgColor });
  if (bgImage && bgImage !== 'none') {
    const parsed = parseBackgroundLayers(bgImage);
    if (!parsed.allSupported) {
      return { kind: 'nativeBg' };
    }
    for (let i = parsed.layers.length - 1; i >= 0; i -= 1) {
      const l = parsed.layers[i];
      if (l.grad.stops.some((st) => st.color[3] > 0.01)) {
        fills.push({ kind: l.kind, grad: l.grad });
      }
    }
  }
  const paintable = fills.some((f) => (f.kind === 'color' ? f.color[3] > 0.01 : f.grad.stops.some((st) => st.color[3] > 0.01)));
  if (!paintable) return { kind: 'none' };
  return { kind: 'box', bgColor: hasBgColor ? bgColor : null, fills, paintable: true };
}

function matchAny(el, sels) {
  if (!sels || !sels.length || !el || !el.matches) return false;
  for (const sel of sels) {
    try { if (el.matches(sel)) return true; } catch { /* 忽略非法选择器 */ }
  }
  return false;
}

// 识别需要整棵保留 DOM 原生并置顶到覆盖 canvas 之上的模态容器。
function findNativeModals(root, view, overrides) {
  const modals = [];
  const all = root.querySelectorAll('*');
  for (let i = 0; i < all.length; i += 1) {
    const el = all[i];
    if (isSkippedSubtree(el)) continue;
    if (RETAINED_TAGS.has(el.tagName || '') || el.ownerSVGElement) continue;
    let cs;
    try { cs = view.getComputedStyle(el); } catch { continue; }
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0.03) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 40) continue;
    const areaRatio = (r.width * r.height) / Math.max(1, view.innerWidth * view.innerHeight);
    const cls = String((el.getAttribute && el.getAttribute('class')) || '') + ' ' + String(el.id || '');
    const nameHit = /modal|dialog|tutorial|popup|prompt/i.test(cls);
    const bf = cs.backdropFilter || cs.webkitBackdropFilter || '';
    const hasBf = !!bf && bf !== 'none';
    const hasButton = !!el.querySelector('button, [role="button"]');
    const forced = matchAny(el, overrides.nativeModalSelectors);
    const isModal = forced || (nameHit && (hasBf || hasButton) && areaRatio > 0.15) || (hasBf && hasButton && areaRatio >= 0.25 && areaRatio < 1.2 && nameHit);
    if (!isModal) continue;
    // 必须真的包含可见卡片/面板背景或文本，避免把普通整页 screen 容器误置頂
    if (!el.querySelector('.card, [class*="card"], [class*="panel"]') && !hasBf) continue;
    if (modals.some((m) => m === el || m.contains(el))) continue;
    // 若该元素是包含其它 screen 的根容器则跳过
    modals.push(el);
  }
  // 只保留最外层（去掉互为祖先的重复项）
  return modals.filter((m) => !modals.some((other) => other !== m && other.contains(m)));
}

function charInLine(node, idx, lineRect) {
  const doc = node.ownerDocument;
  const r = doc.createRange();
  r.setStart(node, idx);
  r.setEnd(node, idx + 1);
  const cr = r.getBoundingClientRect();
  const cy = cr.top + cr.height / 2;
  return cy >= lineRect.top - 2 && cy <= lineRect.bottom + 2;
}

function partitionLines(doc, node, lineRects) {
  const raw = node.nodeValue || '';
  const n = raw.length;
  const groups = lineRects.map(() => []);
  if (lineRects.length === 1) {
    for (let i = 0; i < n; i += 1) groups[0].push(i);
    return groups;
  }
  // 二分查找每行起始字符下标（range 高度中心落入该行 rect）
  let cursor = 0;
  for (let li = 0; li < lineRects.length; li += 1) {
    const lr = lineRects[li];
    let lo = cursor;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const r = doc.createRange();
      r.setStart(node, mid);
      r.setEnd(node, mid + 1);
      const cr = r.getBoundingClientRect();
      const cy = cr.top + cr.height / 2;
      if (cy < lr.top + Math.min(4, lr.height * 0.25)) lo = mid + 1;
      else hi = mid;
    }
    const startIdx = li === 0 ? 0 : lo;
    for (let i = startIdx; i < n; i += 1) {
      if (i >= cursor) groups[li].push(i);
      if (i < n - 1 && li < lineRects.length - 1) {
        const r2 = doc.createRange();
        r2.setStart(node, i + 1);
        r2.setEnd(node, i + 2);
        const cr2 = r2.getBoundingClientRect();
        if (cr2.top > lr.bottom - Math.min(6, lr.height * 0.4)) break;
      }
    }
    cursor = groups[li].length ? groups[li][groups[li].length - 1] + 1 : cursor;
  }
  void charInLine;
  return groups;
}

const fontMeasureCtxCache = new Map();
function getMeasureCtx(doc, view, styles, fontPxCss) {
  let mctx = fontMeasureCtxCache.get(doc);
  if (!mctx) {
    mctx = doc.createElement('canvas').getContext('2d');
    fontMeasureCtxCache.set(doc, mctx);
  }
  const fontStr = `${styles.fontStyle || 'normal'} ${styles.fontWeight || 'normal'} ${fontPxCss}px ${styles.fontFamily || 'sans-serif'}`;
  if (mctx.font !== fontStr) mctx.font = fontStr;
  mctx.textAlign = 'left';
  mctx.textBaseline = 'alphabetic';
  void view;
  return mctx;
}

function baselineForLine(doc, view, styles, fontPx, lineTop, lineHeightPx) {
  let ascent = fontPx * 0.8;
  let descent = fontPx * 0.2;
  try {
    const mctx = getMeasureCtx(doc, view, styles, fontPx);
    const m = mctx.measureText('Mg国');
    if (m && Number.isFinite(m.fontBoundingBoxAscent) && m.fontBoundingBoxAscent > 0) {
      ascent = m.fontBoundingBoxAscent;
      descent = Number.isFinite(m.fontBoundingBoxDescent) ? m.fontBoundingBoxDescent : fontPx * 0.2;
    }
  } catch { /* fallback */ }
  const lh = Number.isFinite(lineHeightPx) && lineHeightPx > 0 ? lineHeightPx : fontPx * 1.2;
  return lineTop + (lh - (ascent + descent)) / 2 + ascent;
}

export function computeCumOpacity(selfOpacity, ancestorOpacities) {
  let op = Number.isFinite(selfOpacity) ? selfOpacity : 1;
  for (const a of ancestorOpacities || []) op *= Number.isFinite(a) ? a : 1;
  return op;
}

export function computeTextAlpha(colorAlpha, styles) {
  const s = styles || {};
  const op = Number.isFinite(s.cumOpacity)
    ? Math.min(1, Math.max(0, s.cumOpacity))
    : (Number.isFinite(s.opacity) ? Math.min(1, Math.max(0, s.opacity)) : 1);
  const ca = Number.isFinite(colorAlpha) ? colorAlpha : 1;
  return ca * op;
}

export function shouldKeepBoxForNativeText(el, nativeBoxKeepSet) {
  return Boolean(el && nativeBoxKeepSet && nativeBoxKeepSet.has(el));
}

export function collectNativeTextHosts(nativeTextParents, domSegments) {
  const hosts = new Set(nativeTextParents || []);
  for (const s of domSegments || []) if (s && s.parent) hosts.add(s.parent);
  return hosts;
}

export function buildNativeBoxKeepSet(hosts) {
  const keep = new Set();
  for (const host of hosts || []) {
    let cur = host;
    while (cur && cur.nodeType === 1) {
      keep.add(cur);
      cur = cur.parentElement;
    }
  }
  return keep;
}

export function shouldKeepNativeGroupOpacity(cumOpacity) {
  return Number.isFinite(cumOpacity) && cumOpacity > 0.03 && cumOpacity < 0.999;
}

export function pushAllNativeSegments(domSegments, segs, seenTextNodes, cur) {
  if (seenTextNodes.has(cur)) return 0;
  let added = 0;
  for (const s of segs) {
    s.nativeKept = true;
    domSegments.push(s);
    added += 1;
  }
  seenTextNodes.add(cur);
  return added;
}

function ancestorOpacitiesOf(el, view) {
  const list = [];
  let q = el ? el.parentElement : null;
  while (q && q.nodeType === 1) {
    try {
      const qcs = view.getComputedStyle(q);
      list.push(parsePx(qcs.opacity, 1));
      if (qcs.display === 'none') break;
    } catch { break; }
    q = q.parentElement;
  }
  return list;
}

function collectTextSegments(doc, parent, textNode, view, clipRect, cumOpacity, preInfo) {
  const raw = textNode.nodeValue || '';
  let s = 0;
  let e = raw.length;
  while (s < e && /\s/.test(raw[s])) s += 1;
  while (e > s && /\s/.test(raw[e - 1])) e -= 1;
  if (s >= e) return [];
  const styles = snapshotStyle(view.getComputedStyle(parent));
  if (cumOpacity !== undefined && Number.isFinite(cumOpacity)) styles.cumOpacity = cumOpacity;
  else {
    let op = styles.opacity;
    let q = parent.parentElement;
    while (q && q.nodeType === 1) {
      try { op *= parseFloat(view.getComputedStyle(q).opacity || '1'); } catch { break; }
      q = q.parentElement;
    }
    styles.cumOpacity = op;
  }
  const fontPx = parsePx(styles.fontSize, 16);
  const lineH = parsePx(styles.lineHeight, fontPx * 1.2);
  const range = doc.createRange();
  range.setStart(textNode, s);
  range.setEnd(textNode, e);
  const rr = range.getBoundingClientRect();
  if (!rr || rr.width < 0.5 || rr.height < 0.5) return [];
  let lineRects = Array.from(range.getClientRects()).filter((r) => r.width > 0.5 && r.height > 0.5);
  if (!lineRects.length) lineRects = [rr];
  lineRects.sort((a, b) => (a.top - b.top) || (a.left - b.left));

  if (lineRects.length <= 1 || !preInfo || !preInfo.forceLinePartition) {
    const trimmedRaw = raw.slice(s, e).replace(/\s+/g, ' ').trim();
    if (!trimmedRaw) return [];
    const lhUse = styles.lineHeight === 'normal' ? rr.height : (lineH || rr.height);
    // Range rect 高度为 inline content area 高（可能因字体度量大于 CSS line-height），先还原 line-box 顶再算 half-leading 基线。
    const lineBoxTop = styles.lineHeight === 'normal' ? rr.top : rr.top + Math.max(0, (rr.height - lhUse) / 2);
    const baselineY = baselineForLine(doc, view, styles, fontPx, lineBoxTop, lhUse);
    const h = Math.min(rr.height, fontPx * 1.3);
    const top = baselineY - fontPx * 0.84;
    let rect = [rr.left, top, rr.width, Math.max(h, fontPx)];
    if (clipRect) {
      rect = clipRectToRect(rect, clipRect);
      if (!rect) return [];
    }
    return [{
      text: trimmedRaw,
      fullText: trimmedRaw,
      lineIndex: 0,
      textNode,
      start: s,
      end: e,
      parent,
      styles,
      fontPx,
      baselineY,
      penLeft: rr.left,
      rect,
      rawRect: [rr.left, rr.top, rr.width, rr.height],
    }];
  }

  const groups = partitionLines(doc, textNode, lineRects);
  const segs = [];
  for (let li = 0; li < groups.length; li += 1) {
    const idxs = groups[li];
    if (!idxs.length) continue;
    const i0 = idxs[0];
    const i1 = idxs[idxs.length - 1] + 1;
    const lrRange = doc.createRange();
    lrRange.setStart(textNode, i0);
    lrRange.setEnd(textNode, i1);
    const lrr = lrRange.getBoundingClientRect();
    if (!lrr || lrr.width < 1 || lrr.height < 1) continue;
    const lineText = raw.slice(i0, i1).replace(/\s+/g, ' ').trim();
    if (!lineText) continue;
    const lineBox = lineRects[Math.min(li, lineRects.length - 1)];
    const baselineY = baselineForLine(doc, view, styles, fontPx, lrrTopOf(lineBox), lineH);
    let rect = [lrr.left, baselineY - fontPx * 0.84, lrr.width, Math.max(fontPx * 1.16, fontPx)];
    if (clipRect) {
      rect = clipRectToRect(rect, clipRect);
      if (!rect) continue;
    }
    segs.push({
      text: lineText,
      fullText: raw.slice(s, e).replace(/\s+/g, ' ').trim(),
      lineIndex: li,
      textNode,
      start: i0,
      end: i1,
      parent,
      styles,
      fontPx,
      baselineY,
      penLeft: lrr.left,
      rect,
      rawRect: [lrr.left, lrr.top, lrr.width, lrr.height],
    });
  }
  return segs;
}

function lrrTopOf(r) { return r.top; }

function clipRectToRect(rect, clip) {
  const x0 = Math.max(rect[0], clip[0]);
  const y0 = Math.max(rect[1], clip[1]);
  const x1 = Math.min(rect[0] + rect[2], clip[0] + clip[2]);
  const y1 = Math.min(rect[1] + rect[3], clip[1] + clip[3]);
  if (x1 <= x0 || y1 <= y0) return null;
  return [x0, y0, x1 - x0, y1 - y0];
}

function intersectsRect(r, b) {
  const x0 = Math.max(r[0], b[0]);
  const y0 = Math.max(r[1], b[1]);
  const x1 = Math.min(r[0] + r[2], b[0] + b[2]);
  const y1 = Math.min(r[1] + r[3], b[1] + b[3]);
  return x1 > x0 && y1 > y0;
}

// 从 rect 中减去被原生置顶模态不透明卡片遮挡的部分；若完全被遮挡则返回空数组。
function subtractOccluder(rect, occ) {
  if (!intersectsRect(rect, occ)) return [rect];
  const x0 = Math.max(rect[0], occ[0]);
  const y0 = Math.max(rect[1], occ[1]);
  const x1 = Math.min(rect[0] + rect[2], occ[0] + occ[2]);
  const y1 = Math.min(rect[1] + rect[3], occ[1] + occ[3]);
  const pieces = [
    [rect[0], rect[1], x0 - rect[0], rect[3]],
    [x1, rect[1], rect[0] + rect[2] - x1, rect[3]],
    [Math.max(rect[0], x0), rect[1], x1 - Math.max(rect[0], x0), y0 - rect[1]],
    [Math.max(rect[0], x0), y1, x1 - Math.max(rect[0], x0), rect[1] + rect[3] - y1],
  ].filter((r) => r[2] >= 3 && r[3] >= 4);
  pieces.sort((a, b) => b[2] * b[3] - a[2] * a[3]);
  return pieces.length ? [pieces[0]] : [];
}

export function isOpaqueOccluderStyle(csLike, tagName, opts) {
  const tag = String(tagName || '').toUpperCase();
  if (tag === 'HTML' || tag === 'BODY' || tag === 'CANVAS' || tag === 'SVG' || tag === 'IMG' || tag === 'VIDEO') return false;
  const cs = csLike || {};
  const bg = parseColor(cs.backgroundColor || '');
  if (bg && bg[3] >= 0.85) return true;
  if (opts && opts.inModal && bg && bg[3] >= 0.7) return true;
  const bgi = cs.backgroundImage || '';
  if (bgi && bgi !== 'none' && bgi.includes('gradient(')) {
    const parsed = parseBackgroundLayers(bgi);
    if (parsed.allSupported && parsed.layers.length === 1) {
      const stops = parsed.layers[0].grad.stops || [];
      if (stops.length && stops.every((s) => s.color && s.color[3] >= 0.85)) return true;
    }
  }
  return false;
}

export function pickOccluder(stackElements, selfParent, options = {}) {
  const opts = options || {};
  const getStyle = opts.getStyle || ((h) => (h && h.cs) || {});
  const isModalTree = opts.isModalTree || ((h) => !!(h && h.inModal));
  const isSelfOrAnc = opts.isSelfOrAncestor || ((h) => h === selfParent);
  const isDescOfSelf = opts.isDescendant || (() => false);
  const isAfterSelf = opts.isAfterSelf || ((h) => !!(h && h.afterSelf));
  const stack = Array.isArray(stackElements) ? stackElements : [];
  const selfInModal = isModalTree(selfParent);
  for (const h of stack) {
    if (!h) continue;
    if (h.nodeType !== undefined && h.nodeType !== 1) continue;
    const tag = String(h.tagName || '').toUpperCase();
    const id = h.id || '';
    if (id === CANVAS_ID || id === BADGE_ID) continue;
    if (isSelfOrAnc(h)) break;
    if (isDescOfSelf(h)) continue;
    if (tag === 'HTML' || tag === 'BODY' || tag === 'CANVAS' || tag === 'SVG') continue;
    const hInModal = isModalTree(h);
    let above = false;
    if (hInModal && !selfInModal) above = true;
    else if (!hInModal && selfInModal) above = false;
    else {
      const csH = getStyle(h) || {};
      const csS = getStyle(selfParent) || {};
      const posH = !!(csH.position && csH.position !== 'static');
      const posS = !!(csS.position && csS.position !== 'static');
      const zh = parseInt(csH.zIndex, 10); const zs = parseInt(csS.zIndex, 10);
      const zhn = Number.isFinite(zh) ? zh : 0; const zsn = Number.isFinite(zs) ? zs : 0;
      if (zhn !== zsn && (posH || posS)) above = zhn > zsn;
      else if (posH !== posS) above = posH && !posS;
      else above = !!isAfterSelf(h);
    }
    if (!above) continue;
    if (isOpaqueOccluderStyle(getStyle(h) || {}, tag, { inModal: hInModal })) return h;
  }
  return null;
}

function isTextOccludedAt(doc, el, rect, modals) {
  if (!doc || !el || typeof doc.elementsFromPoint !== 'function') return false;
  const vw = doc.documentElement ? doc.documentElement.clientWidth : 1e9;
  const vh = doc.documentElement ? doc.documentElement.clientHeight : 1e9;
  const pts = [
    [rect[0] + rect[2] * 0.5, rect[1] + rect[3] * 0.5],
    [rect[0] + rect[2] * 0.2, rect[1] + rect[3] * 0.35],
    [rect[0] + rect[2] * 0.8, rect[1] + rect[3] * 0.35],
    [rect[0] + rect[2] * 0.2, rect[1] + rect[3] * 0.7],
    [rect[0] + rect[2] * 0.8, rect[1] + rect[3] * 0.7],
  ];
  const view = doc.defaultView;
  const inModal = (node) => {
    if (!node) return false;
    if (Array.isArray(modals)) {
      for (const m of modals) { if (m === node || (m.contains && m.contains(node))) return true; }
      return false;
    }
    try { return !!(node.closest && node.closest('[data-au-modal="1"]')); } catch { return false; }
  };
  const styleCache = new Map();
  const getStyle = (h) => {
    if (styleCache.has(h)) return styleCache.get(h);
    let cs = {};
    try { cs = view ? view.getComputedStyle(h) : {}; } catch { cs = {}; }
    const wrap = {
      backgroundColor: cs.backgroundColor || '',
      backgroundImage: cs.backgroundImage || '',
      position: cs.position || 'static',
      zIndex: cs.zIndex || 'auto',
    };
    styleCache.set(h, wrap);
    return wrap;
  };
  const isAfterSelf = (h) => {
    try { return !!(el.compareDocumentPosition(h) & 4); } catch { return false; }
  };
  const opts = {
    getStyle,
    isModalTree: inModal,
    isSelfOrAncestor: (h) => h === el || !!(h && h.contains && h.contains(el)),
    isDescendant: (h) => !!(el && el.contains && el.contains(h)),
    isAfterSelf,
  };
  let occPoints = 0;
  let valid = 0;
  let centerOcc = false;
  for (let i = 0; i < pts.length; i += 1) {
    const cx = pts[i][0]; const cy = pts[i][1];
    if (cx < 0 || cy < 0 || cx >= vw || cy >= vh) continue;
    let hits = [];
    try { hits = doc.elementsFromPoint(cx, cy) || []; } catch { continue; }
    valid += 1;
    const occ = pickOccluder(hits, el, opts);
    if (occ) {
      occPoints += 1;
      if (i === 0) centerOcc = true;
    }
  }
  if (!valid) return false;
  return centerOcc && occPoints >= Math.ceil(valid / 2);
}

function isUnderNativeModalScrim(seg, modals) {
  if (!Array.isArray(modals) || !modals.length || !seg || !seg.parent) return false;
  for (const m of modals) { if (m === seg.parent || (m.contains && m.contains(seg.parent))) return false; }
  const r = seg.rawRect || seg.rect;
  if (!r) return false;
  const cx = r[0] + r[2] / 2; const cy = r[1] + r[3] / 2;
  for (const m of modals) {
    if (!m.getBoundingClientRect) continue;
    let cs = null;
    try { cs = m.ownerDocument.defaultView.getComputedStyle(m); } catch { cs = null; }
    const bf = cs ? (cs.backdropFilter || cs.webkitBackdropFilter || 'none') : 'none';
    const bg = cs ? parseColor(cs.backgroundColor || '') : null;
    if ((bf === 'none' || !bf) && !(bg && bg[3] >= 0.3)) continue;
    const mr = m.getBoundingClientRect();
    if (cx >= mr.left && cx <= mr.right && cy >= mr.top && cy <= mr.bottom) return true;
  }
  return false;
}

function buildRenderedText(doc, webglSegs, domSegs, modals) {
  const nativeKeptEntries = [];
  const webglEntries = [];
  for (const s of webglSegs) {
    const r = (s.rawRect || s.rect).slice();
    if (r[2] >= 2 && r[3] >= 2) webglEntries.push({ text: s.text, rect: r, source: 'webgl', priority: 1, seg: s });
  }
  for (const s of domSegs) {
    const rawR = (s.rawRect || s.rect).slice();
    const fp = Number.isFinite(s.fontPx) ? s.fontPx : rawR[3];
    const tightH = Math.max(8, Math.min(rawR[3], fp * 1.1));
    const cy = rawR[1] + rawR[3] / 2;
    const r = [rawR[0], cy - tightH / 2, rawR[2], tightH];
    if (r[2] >= 2 && r[3] >= 2) nativeKeptEntries.push({ text: s.text, rect: r, source: 'dom', priority: 3, seg: s, nativeKept: true });
  }
  const accepted = nativeKeptEntries.slice();
  for (const cand of webglEntries) {
    let r = cand.rect;
    let ok = true;
    for (const prev of accepted) {
      if (!isReportOverlap(r, prev.rect)) continue;
      const trimmed = trimAgainst(r, prev.rect);
      if (trimmed) r = trimmed;
      else { ok = false; break; }
    }
    if (ok) {
      cand.rect = r;
      accepted.push(cand);
    }
  }
  const out = [];
  for (const e of accepted) {
    const r = e.rect.map((v) => Math.round(v * 100) / 100);
    const item = { text: e.text, rect: r, source: e.source };
    if (isUnderNativeModalScrim(e.seg, modals)) {
      // 毛玻璃遮罩下方文字仍在 canvas 绘制，由上方模态 backdrop-filter 自然模糊；
      // item.occluded=true 仅供重叠豁免，seg.occluded 保持 false 以实际绘制 WebGL 像素。
      item.occluded = true;
      e.seg.occluded = false;
      out.push(item);
      continue;
    }
    if (typeof e.seg.occluded === 'boolean') item.occluded = e.seg.occluded;
    else {
      try { item.occluded = isTextOccludedAt(doc, e.seg.parent, (e.seg.rawRect || e.rect).slice(), modals); } catch { item.occluded = false; }
    }
    e.seg.occluded = item.occluded;
    out.push(item);
  }
  out.sort((a, b) => (a.rect[1] - b.rect[1]) || (a.rect[0] - b.rect[0]));
  return out;
}

function rectInterArea(a, b) {
  const w = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
  return w > 0 && h > 0 ? w * h : 0;
}

function isReportOverlap(a, b) {
  const inter = rectInterArea(a, b);
  if (inter <= 0) return false;
  const minArea = Math.min(a[2] * a[3], b[2] * b[3]);
  if (inter / minArea <= 0.25) return false;
  const dist = Math.hypot(a[0] + a[2] / 2 - (b[0] + b[2] / 2), a[1] + a[3] / 2 - (b[1] + b[3] / 2));
  return dist > Math.min(a[3], b[3]) * 0.35;
}

function trimAgainst(a, b) {
  const cands = [
    [b[0] + b[2], a[1], a[0] + a[2] - (b[0] + b[2]), a[3]],
    [a[0], a[1], b[0] - a[0], a[3]],
    [a[0], b[1] + b[3], a[2], a[1] + a[3] - (b[1] + b[3])],
    [a[0], a[1], a[2], b[1] - a[1]],
  ].filter((r) => r[2] >= 4 && r[3] >= 4 && !isReportOverlap(r, b));
  if (cands.length) {
    cands.sort((p, q) => q[2] * q[3] - p[2] * p[3]);
    return cands[0];
  }
  // 退化为不重叠的小角标（保持 recall 几何相交）
  const tiny = [a[0], a[1], Math.min(a[2], 6), Math.min(a[3], 6)];
  return isReportOverlap(tiny, b) ? null : tiny;
}

function collectFrameData(doc, overrides) {
  const view = doc.defaultView || window;
  const root = doc.documentElement;
  const modals = findNativeModals(root, view, overrides || {});

  // 模态内部子树：全部原生 DOM 显示（背景/文字均保留，不画 overlay、不隐藏）
  const modalOccluders = [];
  const modalBoxes = [];
  for (const m of modals) {
    const mr = m.getBoundingClientRect();
    modalBoxes.push([mr.left, mr.top, mr.width, mr.height]);
    const nodes = [m, ...m.querySelectorAll('*')];
    for (const d of nodes) {
      if (!d.getBoundingClientRect) continue;
      const cs = view.getComputedStyle(d);
      if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0.05) continue;
      const r = d.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const bg = parseColor(cs.backgroundColor);
      const alpha = bg ? bg[3] : 0;
      const bgi = cs.backgroundImage || '';
      if (alpha > 0.65 || (bgi && bgi.includes('gradient') && alpha !== 0)) {
        modalOccluders.push([r.left, r.top, r.width, r.height]);
      }
    }
  }

  const isInNativeModal = (el) => !!(el && el.closest && modals.some((m) => m === el || m.contains(el)));
  const isInFloaters = (el) => !!(el && el.closest && el.closest('#floaters, .floater'));


  const boxes = [];
  const candidateElements = [];
  const markB = [];
  const markT = [];
  const webglSegments = [];
  const domSegments = [];
  const keepElements = new Map(); // el -> originalColorString（DOM 原生文字颜色保护）
  const pseudoCache = new Map();

  const inIgnored = (el) => matchAny(el, overrides && overrides.ignoreSelector);
  const inForceDom = (el) => matchAny(el, overrides && overrides.forceDomTextSelectors);
  const inSkipBox = (el) => matchAny(el, overrides && overrides.skipBoxSelectors);

  const tw = doc.createTreeWalker(root, view.NodeFilter.SHOW_TEXT);
  const textNodes = [];
  let tn = tw.nextNode();
  while (tn) {
    textNodes.push(tn);
    tn = tw.nextNode();
  }
  const drawnParents = new Set();
  const nativeTextParents = new Set();
  const seenTextNodes = new Set();

  const pushNativeText = (nativeHost, textParent, cur, cumOpacity, preInfo) => {
    if (seenTextNodes.has(cur)) return;
    nativeTextParents.add(nativeHost);
    nativeTextParents.add(textParent);
    keepElements.set(textParent, textParent === nativeHost ? (view.getComputedStyle(textParent).color || '') : (view.getComputedStyle(textParent).color || ''));
    const segs = collectTextSegments(doc, textParent, cur, view, null, cumOpacity, preInfo);
    pushAllNativeSegments(domSegments, segs, seenTextNodes, cur);
  };
  const tfCache = new Map();
  const rangeRectInfo = (node) => {
    try {
      const r = doc.createRange();
      r.setStart(node, 0);
      r.setEnd(node, (node.nodeValue || '').length);
      const rects = Array.from(r.getClientRects()).filter((x) => x.width > 0.5 && x.height > 0.5);
      let multi = false;
      for (let i = 1; i < rects.length; i += 1) {
        if (Math.abs(rects[i].top - rects[0].top) > rects[0].height * 0.5) { multi = true; break; }
      }
      return multi;
    } catch { return false; }
  };

  for (const cur of textNodes) {
    const parent = cur.parentElement;
    if (!parent || isSkippedSubtree(parent, doc)) continue;
    if (TEXT_SKIP_TAGS.has(parent.tagName || '')) continue;
    if (parent.closest && (parent.closest('svg') || parent.closest('#floaters, .floater'))) continue;
    if (parent === doc.body || parent === doc.documentElement) continue;
    const rawText = cur.nodeValue;
    if (!rawText || !rawText.trim()) continue;
    let p = parent;
    let inRetained = false;
    while (p) {
      if (RETAINED_TAGS.has(p.tagName || '')) { inRetained = true; break; }
      p = p.parentElement;
    }
    if (inRetained) continue;
    if (inIgnored(parent)) continue;

    if (isInNativeModal(parent)) {
      let st = null;
      try { st = snapshotStyle(view.getComputedStyle(parent)); } catch { continue; }
      pushNativeText(parent, parent, cur, undefined, { forceLinePartition: rangeRectInfo(cur) });
      continue;
    }

    let styles;
    try { styles = snapshotStyle(view.getComputedStyle(parent)); } catch { continue; }
    if (styles.display === 'none' || styles.visibility === 'hidden' || styles.opacity <= 0.03) continue;
    const op = computeCumOpacity(styles.opacity, ancestorOpacitiesOf(parent, view));
    if (op <= 0.03) continue;
    styles.cumOpacity = op;

    const forceDom = inForceDom(parent);
    const pseudoText = getPseudoStyles(parent, view, pseudoCache).textContent;
    const multiLine = rangeRectInfo(cur);
    let textChildCount = 0;
    let hasPrevElementSibling = false;
    for (const ch of parent.childNodes) {
      if (ch.nodeType === 3 && (ch.nodeValue || '').trim()) textChildCount += 1;
    }
    for (let sib = parent.previousElementSibling; sib; sib = sib.previousElementSibling) {
      hasPrevElementSibling = true;
      break;
    }
    const layoutInfo = {
      hasTransform: effectiveNonTranslationTransform(parent, view, styles, tfCache),
      blurredShadow: hasBlurredTextShadow(styles.textShadow),
      multiLine,
      hasChildElements: parent.children && parent.children.length > 0,
      letterSpacingPx: parsePx(styles.letterSpacing, 0),
      textChildCount: textChildCount + (hasPrevElementSibling ? 1 : 0),
      hasElementChildren: (parent.children && parent.children.length > 0) || hasPrevElementSibling,
    };
    const scrimModalActive = modals.some((m) => {
      try {
        const mcs = view.getComputedStyle(m);
        const bf = mcs.backdropFilter || mcs.webkitBackdropFilter || 'none';
        return bf && bf !== 'none';
      } catch { return false; }
    });
    // CSS 祖先 opacity<1 构成组透明度合成（背景与文字先一起画再整体乘 alpha）；
    // 拆成独立 WebGL 文字再叠 DOM 背景会造成对比度二次衰减，因此组透明元素统一保留原生 DOM 文字。
    let scrimNativeText = false;
    if (scrimModalActive) {
      const underScrim = isTextUnderScrimRect(parent, cur, modals, view);
      if (underScrim) {
        scrimNativeText = shouldKeepTextNativeUnderScrim({
          underScrim: true,
          hasShadow: hasVisibleTextShadow(styles.textShadow),
          fontPx: parsePx(styles.fontSize, 16),
        });
      }
    }
    let nativeT = hasNativeText(styles) || forceDom || pseudoText || shouldUseNativeTextLayout(layoutInfo) || shouldKeepNativeGroupOpacity(op) || scrimNativeText;
    if (scrimModalActive && !isInNativeModal(parent) && !hasNativeText(styles) && !pseudoText && !shouldKeepNativeGroupOpacity(op) && !scrimNativeText) nativeT = false;
    if (nativeT) nativeTextParents.add(parent);
  }

  const hasNativeTextAncestor = (el) => {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (nativeTextParents.has(cur) && !isInNativeModal(cur)) return cur;
      cur = cur.parentElement;
    }
    return null;
  };
  const nativeHostStyle = new Map();

  for (const cur of textNodes) {
    const parent = cur.parentElement;
    if (!parent || isSkippedSubtree(parent, doc)) continue;
    if (TEXT_SKIP_TAGS.has(parent.tagName || '')) continue;
    if (parent.closest && (parent.closest('svg') || parent.closest('#floaters, .floater'))) continue;
    if (parent === doc.body || parent === doc.documentElement) continue;
    const rawText = cur.nodeValue;
    if (!rawText || !rawText.trim()) continue;
    let p = parent;
    let inRetained = false;
    while (p) {
      if (RETAINED_TAGS.has(p.tagName || '')) { inRetained = true; break; }
      p = p.parentElement;
    }
    if (inRetained || inIgnored(parent)) continue;
    if (seenTextNodes.has(cur)) continue;
    if (isInNativeModal(parent)) {
      let st = null;
      try { st = snapshotStyle(view.getComputedStyle(parent)); } catch { continue; }
      pushNativeText(parent, parent, cur, undefined, { forceLinePartition: rangeRectInfo(cur) });
      continue;
    }

    const nativeHost = hasNativeTextAncestor(parent);
    if (nativeHost) {
      let hostSt = nativeHostStyle.get(nativeHost);
      if (!hostSt) {
        try { hostSt = snapshotStyle(view.getComputedStyle(nativeHost)); } catch { continue; }
        hostSt.cumOpacity = computeCumOpacity(hostSt.opacity, ancestorOpacitiesOf(nativeHost, view));
        nativeHostStyle.set(nativeHost, hostSt);
      }
      let st = null;
      try { st = snapshotStyle(view.getComputedStyle(parent)); } catch { continue; }
      if (st.display === 'none' || st.visibility === 'hidden' || hostSt.cumOpacity <= 0.03 || hostSt.display === 'none' || hostSt.visibility === 'hidden') continue;
      const selfOp = computeCumOpacity(st.opacity, ancestorOpacitiesOf(parent, view));
      st.cumOpacity = selfOp;
      pushNativeText(nativeHost, parent, cur, selfOp, { forceLinePartition: nativeHost === parent ? rangeRectInfo(cur) : true });
      continue;
    }

    let styles;
    try { styles = snapshotStyle(view.getComputedStyle(parent)); } catch { continue; }
    if (styles.display === 'none' || styles.visibility === 'hidden' || styles.opacity <= 0.03) continue;
    const op = computeCumOpacity(styles.opacity, ancestorOpacitiesOf(parent, view));
    if (op <= 0.03) continue;
    styles.cumOpacity = op;
    const segs = collectTextSegments(doc, parent, cur, view, null, op, { forceLinePartition: false });
    if (!segs.length) continue;
    for (const s of segs) seenTextNodes.add(s.textNode);
    drawnParents.add(parent);
    for (const s of segs) webglSegments.push(s);
  }

  const walker = doc.createTreeWalker(root, view.NodeFilter.SHOW_ELEMENT);
  let node = walker.nextNode();
  while (node) {
    const el = node;
    node = walker.nextNode();
    if (isSkippedSubtree(el)) continue;
    if (el === doc.documentElement || el === doc.body) continue;
    if (RETAINED_TAGS.has(el.tagName || '')) continue;
    if (el.ownerSVGElement) continue;
    if (isInNativeModal(el) || isInFloaters(el)) continue;
    if (inIgnored(el)) continue;

    let styles;
    try { styles = snapshotStyle(view.getComputedStyle(el)); } catch { continue; }
    if (styles.display === 'none' || styles.visibility === 'hidden' || styles.opacity <= 0.03) continue;
    let op = styles.opacity;
    let p = el.parentElement;
    while (p && p.nodeType === 1) {
      const pcs = view.getComputedStyle(p);
      op *= parseFloat(pcs.opacity || '1');
      if (op <= 0.03) break;
      p = p.parentElement;
    }
    if (op <= 0.03) continue;
    styles.cumOpacity = op;

    const rect = el.getBoundingClientRect();
    if (!rect || rect.width < 1 || rect.height < 1) continue;
    if (rect.bottom < -400 || rect.top > view.innerHeight + 400 || rect.right < -400 || rect.left > view.innerWidth + 400) continue;

    const verdict = classifyBox(el, styles, rect, view, pseudoCache);
    candidateElements.push({ el, rect, styles, verdict });
  }

  // 原生 DOM 视觉元素通过 data-au-top（z-index 2147483001）整体抬到 WebGL canvas（2147483000）之上，
  // 位于 data-au-modal（2147483002）之下；因此父背景盒无需因子文字/nativeBg 矩形相交而退回 DOM。
  const topSet = new Set();
  const scrimModalActiveForTop = modals.some((m) => {
    try {
      const mcs = view.getComputedStyle(m);
      const bf = mcs.backdropFilter || mcs.webkitBackdropFilter || 'none';
      return bf && bf !== 'none';
    } catch { return false; }
  });
  const nativeGuardRects = [];
  if (!scrimModalActiveForTop) {
    for (const np of nativeTextParents) {
      if (!np.getBoundingClientRect || isInNativeModal(np)) continue;
      const r = np.getBoundingClientRect();
      if (r.width >= 1 && r.height >= 1) topSet.add(np);
    }
  } else {
    for (const np of nativeTextParents) {
      if (isInNativeModal(np) || !np.getBoundingClientRect) continue;
      const r = np.getBoundingClientRect();
      if (r.width >= 1 && r.height >= 1) nativeGuardRects.push([r.left, r.top, r.width, r.height]);
    }
  }
  for (const m of modals) topSet.delete(m);
  const markTop = Array.from(topSet);

  // 大面积整屏背景层（>=20% 视口，如 vignette 或 screen 底色）保留 DOM 原生绘制，
  // 避免 WebGL 覆盖层进入 modal backdrop-filter 采样背景根改变毛玻璃底色。
  // 凡自身或祖先链上承载原生 DOM 文字的容器（含 data-au-top 无法穿透低 z-index 层叠上下文的情形），
  // 背景盒一律保留原生 DOM，绝不画进顶层 WebGL canvas 盖在下方 DOM 文字之上。
  const nativeTextHostSet = collectNativeTextHosts(nativeTextParents, domSegments);
  const nativeBoxKeepSet = buildNativeBoxKeepSet(nativeTextHostSet);

  const bigBgVwArea = Math.max(1, view.innerWidth * view.innerHeight);
  for (const c of candidateElements) {
    const { el, rect, styles, verdict } = c;
    if (verdict.kind !== 'box' || inSkipBox(el)) continue;
    if (shouldKeepBoxForNativeText(el, nativeBoxKeepSet)) continue;
    if (!verdict.paintable || !(styles.cumOpacity > 0.01)) continue;
    if (rect.width * rect.height >= bigBgVwArea * 0.2) continue;
    const bRect = [rect.left, rect.top, rect.width, rect.height];
    if (nativeGuardRects.some((gr) => {
      const iw = Math.min(bRect[0] + bRect[2], gr[0] + gr[2]) - Math.max(bRect[0], gr[0]);
      const ih = Math.min(bRect[1] + bRect[3], gr[1] + gr[3]) - Math.max(bRect[1], gr[1]);
      return iw > 1 && ih > 1;
    })) continue;
    markB.push(el);
    boxes.push({ rect: bRect, styles, verdict, seq: boxes.length });
  }

  // 给「全部直接可见文本节点都由 overlay 画」的元素打 data-au-t；
  // 混合元素不打 data-au-t（防止继承污染兄弟/子级原生文字），若其中有已画的直接文本，
  // 用 <span> 包裹直接文本节点？避免改 DOM 结构（会影响布局/事件），改为给该元素打 data-au-t
  // 并给所有 nativeTextParents 写 keep 规则恢复其原始颜色！
  for (const parent of drawnParents) {
    if (hasNativeTextAncestor(parent)) continue;
    markT.push(parent);
  }
  for (const np of nativeTextParents) {
    if (!keepElements.has(np)) {
      try { keepElements.set(np, view.getComputedStyle(np).color || 'inherit'); } catch { /* noop */ }
    }
  }

  // 生成 keep 规则：所有原生 DOM 文字元素（nativeTextParents + 模态内文本元素）
  // 都显式恢复原 color，避免祖先 data-au-t 继承污染。
  const keepColorMap = new Map(keepElements);
  const keptTextParents = new Set();
  for (const s of domSegments) if (s.parent) keptTextParents.add(s.parent);
  for (const parent of keptTextParents) {
    if (!keepColorMap.has(parent)) {
      try { keepColorMap.set(parent, view.getComputedStyle(parent).color); } catch { /* noop */ }
    }
  }

  return { boxes, webglSegments, domSegments, markB, markT, markTop, topSet, modals, modalOccluders, keepColorMap };
}

// ---------------------------------------------------------------------------
// 绘制批：盒子（圆角 SDF + 多层 linear-gradient 顶点色）与文字（字形图集）
// ---------------------------------------------------------------------------

function fontCssFor(styles) {
  return (px) => `${styles.fontStyle || 'normal'} ${styles.fontWeight || 'normal'} ${px}px ${styles.fontFamily || 'sans-serif'}`;
}

function parseTextShadows(ts) {
  if (!ts || ts === 'none') return [];
  const out = [];
  for (const layer of splitTopLevel(ts, ',')) {
    const colorMatch = layer.match(/rgba?\([^)]*\)|hsla?\([^)]*\)|color\([^)]*\)|#[0-9a-f]{3,8}\b/i);
    const color = colorMatch ? parseColor(colorMatch[0]) : null;
    const rest = layer.replace(/rgba?\([^)]*\)|hsla?\([^)]*\)|color\([^)]*\)|#[0-9a-f]{3,8}\b/gi, ' ');
    if (!color) continue;
    const lens = rest.trim().split(/\s+/).map((s) => parseFloat(s)).filter((v) => Number.isFinite(v));
    if (lens.length < 2) continue;
    const blur = lens.length > 2 ? lens[2] : 0;
    if (blur > 0.5) continue;
    out.push({ dx: lens[0], dy: lens[1], color });
  }
  return out;
}

function emptyBatch() {
  return { pos: [], local: [], color: [], box: [] };
}

function pushQuad(arr, quad, localUV, colors, boxDims) {
  const idx = [0, 1, 2, 0, 2, 3];
  for (const i of idx) {
    arr.pos.push(quad[i][0], quad[i][1]);
    arr.local.push(localUV[i][0], localUV[i][1]);
    arr.color.push(colors[i][0], colors[i][1], colors[i][2], colors[i][3]);
    arr.box.push(boxDims[i][0], boxDims[i][1], boxDims[i][2]);
  }
}

function mergeBatch(dst, src) {
  dst.pos.push(...src.pos);
  dst.local.push(...src.local);
  dst.color.push(...src.color);
  dst.box.push(...src.box);
}

function resolveRadialSizeSpec(spec, base) {
  if (!spec || !spec.v) return null;
  const v = String(spec.v).trim();
  if (v.endsWith('%')) {
    const p = parseFloat(v);
    return Number.isFinite(p) && p > 0 ? (p / 100) * base : null;
  }
  const n = parseFloat(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function computeRadialRadii(grad, w, h) {
  const g = grad || {};
  const width = Math.max(1, Number(w) || 1);
  const height = Math.max(1, Number(h) || 1);
  const cx = g.cxPx !== null && g.cxPx !== undefined ? g.cxPx : (Number(g.cx) || 0) * width;
  const cy = g.cyPx !== null && g.cyPx !== undefined ? g.cyPx : (Number(g.cy) || 0) * height;
  const dx = Math.max(0.5, Math.max(cx, width - cx));
  const dy = Math.max(0.5, Math.max(cy, height - cy));
  if (g.shape === 'circle') {
    const r = resolveRadialSizeSpec(g.rx, Math.max(width, height)) || Math.hypot(dx, dy);
    return { cx, cy, rx: r, ry: r };
  }
  let rx = resolveRadialSizeSpec(g.rx, width);
  let ry = resolveRadialSizeSpec(g.ry, height);
  if (!rx && !ry) {
    rx = dx * Math.SQRT2;
    ry = dy * Math.SQRT2;
  } else {
    if (!rx) rx = ry * (width / height);
    if (!ry) ry = rx * (height / width);
  }
  return { cx, cy, rx, ry };
}

export function radialColorAtPoint(grad, localX, localY, geom) {
  const gm = geom || computeRadialRadii(grad, 100, 100);
  const dx = localX - gm.cx;
  const dy = localY - gm.cy;
  const dPx = Math.hypot(dx, dy);
  const t = Math.hypot(dx / Math.max(0.5, gm.rx), dy / Math.max(0.5, gm.ry));
  const rayLen = t > 1e-6 ? dPx / t : Math.max(gm.rx, gm.ry);
  return gradientColorAt(grad, t, rayLen);
}

function prepareRadialUniformData(grad, pw, ph, op) {
  const gm = computeRadialRadii(grad, pw, ph);
  const pos = resolvedStopPositions(grad, Math.max(gm.rx, gm.ry));
  const allStops = grad.stops.map((st, i) => ({
    pos: pos[i] !== undefined && pos[i] !== null ? pos[i] : 0,
    posPx: st.posPx !== null && st.posPx !== undefined ? st.posPx : -1,
    color: [st.color[0], st.color[1], st.color[2], st.color[3] * op],
  }));
  let stops = allStops;
  if (stops.length > 8) {
    stops = [];
    for (let i = 0; i < 8; i += 1) {
      const t = i / 7;
      const col = gradientColorAt(grad, t, Math.max(gm.rx, gm.ry));
      stops.push({ pos: t, posPx: -1, color: [col[0], col[1], col[2], col[3] * op] });
    }
  }
  return {
    center: [gm.cx, gm.cy],
    radii: [Math.max(0.5, gm.rx), Math.max(0.5, gm.ry)],
    stopCount: stops.length,
    stopPos: stops.map((s) => s.pos),
    stopPx: stops.map((s) => s.posPx),
    stopCol: stops.map((s) => s.color),
  };
}

function buildBoxQuads(item) {
  const { rect, styles, verdict } = item;
  const op = styles.cumOpacity !== undefined ? styles.cumOpacity : styles.opacity;
  const radius = cornerRadius(styles, { width: rect[2], height: rect[3] });
  const fills = verdict.fills || [];
  const pr = paddingBoxRect(rect, { left: styles.bLeft || 0, top: styles.bTop || 0, right: styles.bRight || 0, bottom: styles.bBottom || 0 });
  const px = pr[0]; const py = pr[1]; const pw = pr[2]; const ph = pr[3];
  if (pw < 0.5 || ph < 0.5) return [];
  const pradius = Math.max(0, radius - Math.max(styles.bLeft || 0, styles.bTop || 0, styles.bRight || 0, styles.bBottom || 0));
  const out = [];
  for (const f of fills) {
    if (f.kind === 'color') {
      const base = f.color;
      if (base[3] * op <= 0.001) continue;
      const c = [base[0], base[1], base[2], base[3] * op];
      const arr = emptyBatch();
      const locals = [[0, 0], [pw, 0], [pw, ph], [0, ph]];
      pushQuad(arr, [[px, py], [px + pw, py], [px + pw, py + ph], [px, py + ph]], locals, [c, c, c, c], locals.map(() => [pw, ph, pradius]));
      out.push(arr);
    } else if (f.kind === 'linear') {
      const grad = f.grad;
      const dir = gradientDirection(grad.angleDeg, pw, ph);
      const locals = [[0, 0], [pw, 0], [pw, ph], [0, ph]];
      const colors = locals.map(([lx, ly]) => {
        const t = clamp01(((lx - pw / 2) * dir.dx + (ly - ph / 2) * dir.dy) / dir.len + 0.5);
        const col = gradientColorAt(grad, t, dir.len);
        return [col[0], col[1], col[2], col[3] * op];
      });
      const arr = emptyBatch();
      const quads = [[px, py], [px + pw, py], [px + pw, py + ph], [px, py + ph]];
      pushQuad(arr, quads, locals, colors, locals.map(() => [pw, ph, pradius]));
      out.push(arr);
    } else if (f.kind === 'radial') {
      const arr = emptyBatch();
      const locals = [[0, 0], [pw, 0], [pw, ph], [0, ph]];
      const quads = [[px, py], [px + pw, py], [px + pw, py + ph], [px, py + ph]];
      const white = [1, 1, 1, 1];
      pushQuad(arr, quads, locals, [white, white, white, white], locals.map(() => [pw, ph, pradius]));
      out.push({ radial: true, batch: arr, params: prepareRadialUniformData(f.grad, pw, ph, op) });
    }
  }
  return out;
}

function isCjkBreakChar(ch) {
  const c = ch.codePointAt(0);
  return (c >= 0x1100 && c <= 0x11ff) || (c >= 0x2e80 && c <= 0x9fff) ||
    (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xff60);
}

function tokenize(text) {
  const tokens = [];
  let cur = '';
  const flush = () => { if (cur) { tokens.push({ text: cur, space: false }); cur = ''; } };
  for (const ch of text) {
    if (ch === ' ') { flush(); tokens.push({ text: ' ', space: true }); }
    else if (isCjkBreakChar(ch)) { flush(); tokens.push({ text: ch, space: false }); }
    else cur += ch;
  }
  flush();
  return tokens;
}

const advancePrefixCache = new Map();
function computePrefixAdvances(mctx, text, fontStr) {
  const key = fontStr + '|' + text;
  const hit = advancePrefixCache.get(key);
  if (hit) return hit;
  const arr = new Array(text.length + 1);
  arr[0] = 0;
  for (let i = 1; i <= text.length; i += 1) {
    arr[i] = mctx.measureText(text.slice(0, i)).width;
  }
  if (advancePrefixCache.size > 4000) advancePrefixCache.clear();
  advancePrefixCache.set(key, arr);
  return arr;
}

function buildTextRun(seg, atlas, overrides) {
  const styles = seg.styles;
  if (seg.occluded === true) return { batches: new Map(), glyphs: 0 };
  const scale = overrides && Number.isFinite(overrides.textScale) && overrides.textScale > 0 ? overrides.textScale : 1;
  const fontPx = seg.fontPx * scale;
  const color = parseColor(styles.color) || [1, 1, 1, 1];
  const alpha = computeTextAlpha(color[3], styles);
  if (alpha <= 0.01) return { batches: new Map(), glyphs: 0 };
  const fillCol = [color[0], color[1], color[2], alpha];
  const fontCss = fontCssFor(styles);
  const fontKey = `${styles.fontStyle}|${styles.fontWeight}|${fontPx}|${styles.fontFamily}`;
  const ls = (parsePx(styles.letterSpacing, 0) || 0) * scale;
  const shadows = parseTextShadows(styles.textShadow || '');

  const rawSlice = (seg.textNode.nodeValue || '').slice(seg.start, seg.end).replace(/\s+/g, ' ').trim();
  const dispText = applyTextTransform(rawSlice, styles.textTransform);
  if (!dispText.trim()) return { batches: new Map(), glyphs: 0 };

  const fontPxCss = Math.max(1, fontPx);
  const fontStr = `${styles.fontStyle || 'normal'} ${styles.fontWeight || 'normal'} ${fontPxCss}px ${styles.fontFamily || 'sans-serif'}`;
  const mctx = atlas.measureCtx;
  mctx.font = fontStr;
  mctx.textAlign = 'left';
  const advances = computePrefixAdvances(mctx, dispText, fontStr);

  const batches = new Map();
  const batchFor = (page) => {
    if (!batches.has(page)) batches.set(page, emptyBatch());
    return batches.get(page);
  };
  const drawGlyph = (glyph, x, y, col) => {
    const batch = batchFor(glyph.page);
    const quad = [
      [x, y],
      [x + glyph.cellWcss, y],
      [x + glyph.cellWcss, y + glyph.cellHcss],
      [x, y + glyph.cellHcss],
    ];
    const uv = [[glyph.u0, glyph.v0], [glyph.u1, glyph.v0], [glyph.u1, glyph.v1], [glyph.u0, glyph.v1]];
    pushQuad(batch, quad, uv, [col, col, col, col], [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]]);
  };

  const baselineY = seg.baselineY + (overrides && Number.isFinite(overrides.textOffsetYPx) ? overrides.textOffsetYPx : 0);
  let glyphs = 0;
  for (let i = 0; i < dispText.length; i += 1) {
    const ch = dispText[i];
    if (/\s/.test(ch)) continue;
    const glyph = atlas.glyph(fontKey, ch, fontCss, fontPx);
    if (!glyph) continue;
    const gx = seg.penLeft + advances[i] + i * ls - glyph.padCss;
    const gy = baselineY - glyph.baselineCss;
    for (let si = shadows.length - 1; si >= 0; si -= 1) {
      const sh = shadows[si];
      drawGlyph(glyph, gx + sh.dx, gy + sh.dy, [sh.color[0], sh.color[1], sh.color[2], sh.color[3] * alpha]);
    }
    drawGlyph(glyph, gx, gy, fillCol);
    glyphs += 1;
  }
  return { batches, glyphs };
}

function uploadAndDraw(gl, arr, locs, scale, vbo) {
  if (!arr.pos.length) return 0;
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  const n = arr.pos.length / 2;
  const data = new Float32Array(n * 11);
  for (let i = 0; i < n; i += 1) {
    const o = i * 11;
    data[o] = arr.pos[i * 2] * scale;
    data[o + 1] = arr.pos[i * 2 + 1] * scale;
    data[o + 2] = arr.local[i * 2];
    data[o + 3] = arr.local[i * 2 + 1];
    data[o + 4] = arr.color[i * 4];
    data[o + 5] = arr.color[i * 4 + 1];
    data[o + 6] = arr.color[i * 4 + 2];
    data[o + 7] = arr.color[i * 4 + 3];
    data[o + 8] = arr.box[i * 3] * scale;
    data[o + 9] = arr.box[i * 3 + 1] * scale;
    data[o + 10] = arr.box[i * 3 + 2] * scale;
  }
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STREAM_DRAW);
  const stride = 11 * 4;
  gl.enableVertexAttribArray(locs.pos);
  gl.vertexAttribPointer(locs.pos, 2, gl.FLOAT, false, stride, 0);
  gl.enableVertexAttribArray(locs.local);
  gl.vertexAttribPointer(locs.local, 2, gl.FLOAT, false, stride, 8);
  gl.enableVertexAttribArray(locs.color);
  gl.vertexAttribPointer(locs.color, 4, gl.FLOAT, false, stride, 16);
  gl.enableVertexAttribArray(locs.box);
  gl.vertexAttribPointer(locs.box, 3, gl.FLOAT, false, stride, 32);
  gl.drawArrays(gl.TRIANGLES, 0, n);
  return 1;
}

// ---------------------------------------------------------------------------
// 覆盖层主对象
// ---------------------------------------------------------------------------

export class AuditOverlay {
  constructor(doc) {
    this.doc = doc;
    this.view = doc.defaultView || window;
    this.overrides = this.view.__AUDIT_UI_OVERRIDES__ || {};
    this.canvas = null;
    this.textCanvas = null;
    this.gl = null;
    this.vbo = null;
    this.atlas = null;
    this.dpr = 1;
    this.markedB = [];
    this.markedT = [];
    this.promoted = new Map(); // el -> { prevPosition }
    this.promotedTop = new Map(); // el -> { prevPosition }
    this.keepIds = new Map();
    this.nextKeepId = 0;
    this.activeKeepAttrs = new Map();
    this.badgeCorner = 'br';
    this.dirty = true;
    this.rafId = 0;
    this.activeUntil = 0;
    this.activeFramesRemaining = ACTIVE_FRAME_BUDGET;
    this.animFollowFramesRemaining = ANIM_FOLLOW_MAX_FRAMES;
    this.firstFrameDone = false;
    this.stats = { drawnBoxes: 0, drawnTextRuns: 0, drawnGlyphs: 0, drawCalls: 0 };
    this.renderedText = [];
    this.sampleCache = null;
    this.sampleAt = 0;
    this.inSnapshot = false;
    this.snapshotCount = 0;
    this.snapshotStyle = null;
    this.backLink = null;
    this.moduleUrl = OVERLAY_MODULE_URL;
    this.baseUrl = (() => { try { return new URL('./', this.moduleUrl); } catch { return null; } })();
    this.gameId = resolveGameId(this.view, this.moduleUrl);
    this.entry = 'index.html';
    this.transformStrategy = 'dom-native-transform;backdrop-blur-dom-preserved;modal-subtree-dom-native';
  }

  init() {
    const doc = this.doc;
    const view = this.view;
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent =
      `[${MARK_B}],[${MARK_T}]{transition:none!important}\n` +
      `[${MARK_TOP}="1"]{z-index:2147483001!important}\n` +
      `[${MARK_MODAL}="1"]{z-index:2147483002!important}\n`;
    // badge z-index 2147483003 高于模态 2147483002 保证始终可点
    (doc.head || doc.documentElement).appendChild(style);
    this.styleEl = style;

    const hideStyle = doc.createElement('style');
    hideStyle.id = HIDE_STYLE_ID;
    hideStyle.textContent =
      `[${MARK_B}]{background-color:transparent!important;background-image:none!important;transition:none!important}\n` +
      `[${MARK_T}]{color:transparent!important;-webkit-text-fill-color:transparent!important;transition:none!important}\n`;
    (doc.head || doc.documentElement).appendChild(hideStyle);
    this.hideStyle = hideStyle;

    const keepStyle = doc.createElement('style');
    keepStyle.id = KEEP_STYLE_ID;
    keepStyle.textContent = '';
    (doc.head || doc.documentElement).appendChild(keepStyle);
    this.keepStyle = keepStyle;

    const snapStyle = doc.createElement('style');
    snapStyle.id = SNAP_STYLE_ID;
    snapStyle.textContent = '';
    (doc.head || doc.documentElement).appendChild(snapStyle);
    this.snapshotStyle = snapStyle;

    const canvas = doc.createElement('canvas');
    // id=audit-ui-canvas 使官方像素门豁免隐藏本 canvas；无模态时 z=2147483000 位于 data-au-top(2147483001) 之下，有毛玻璃模态时切为 2147482999 进入模态 backdrop-filter 采样根。
    canvas.id = CANVAS_ID;
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh;z-index:2147483000;pointer-events:none;background:transparent;';
    (doc.body || doc.documentElement).appendChild(canvas);
    this.canvas = canvas;
    this.textCanvas = canvas;

    const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: true, preserveDrawingBuffer: true });
    if (!gl) throw new Error('WebGL2 上下文不可用');
    this.gl = gl;
    this.textGl = gl;
    this.boxProg = compileProgram(gl, BOX_FS_SRC);
    this.texProg = compileProgram(gl, TEX_FS_SRC);
    this.radialProg = compileProgram(gl, RADIAL_FS_SRC);
    this.boxLocs = getLocs(gl, this.boxProg);
    this.texLocs = getLocs(gl, this.texProg);
    this.radialLocs = getLocs(gl, this.radialProg);
    this.radialLocs.center = gl.getUniformLocation(this.radialProg, 'uCenter');
    this.radialLocs.radii = gl.getUniformLocation(this.radialProg, 'uRadii');
    this.radialLocs.stopCount = gl.getUniformLocation(this.radialProg, 'uStopCount');
    this.radialLocs.stopPos = gl.getUniformLocation(this.radialProg, 'uStopPos[0]') || gl.getUniformLocation(this.radialProg, 'uStopPos');
    this.radialLocs.stopPx = gl.getUniformLocation(this.radialProg, 'uStopPx[0]') || gl.getUniformLocation(this.radialProg, 'uStopPx');
    this.radialLocs.stopCol = gl.getUniformLocation(this.radialProg, 'uStopCol[0]') || gl.getUniformLocation(this.radialProg, 'uStopCol');
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);

    this.dpr = Math.min(3, view.devicePixelRatio || 1);
    this.atlas = new GlyphAtlas(gl, this.dpr);
    this.textAtlas = this.atlas;
    this.vbo = createBuffer(gl);
    this.textVbo = this.vbo;
    this.resizeBacking();
    this.createBadge();
  }

  resizeBacking() {
    const view = this.view;
    const w = Math.max(1, Math.round(view.innerWidth * this.dpr));
    const h = Math.max(1, Math.round(view.innerHeight * this.dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    if (this.textCanvas && (this.textCanvas.width !== w || this.textCanvas.height !== h)) {
      this.textCanvas.width = w;
      this.textCanvas.height = h;
    }
  }

  createBadge() {
    const doc = this.doc;
    const badge = doc.createElement('div');
    badge.id = BADGE_ID;
    badge.setAttribute('aria-hidden', 'false');
    badge.style.cssText =
      'position:fixed;right:8px;bottom:4px;z-index:2147483003;pointer-events:none;' +
      'display:flex;align-items:center;gap:5px;padding:1px 6px;border-radius:999px;' +
      'background:rgba(8,14,28,.68);color:#cfe6ff;font:11px/13px system-ui,"Microsoft YaHei",sans-serif;' +
      'box-shadow:0 2px 10px rgba(0,0,0,.35);user-select:none;white-space:nowrap;';
    const label = doc.createElement('span');
    label.textContent = 'Audit UI · WebGL2';
    label.style.cssText = 'line-height:13px;pointer-events:none;';
    const original = computeOriginalHref(this.view, this.entry, this.gameId, this.moduleUrl);
    const back = doc.createElement('a');
    back.textContent = '切回原版';
    back.href = original;
    back.title = '切回原版：' + original;
    back.style.cssText = 'color:#35e0ff;text-decoration:none;cursor:pointer;line-height:13px;pointer-events:auto;';
    this.backLink = back;
    this.updateOriginalLink = () => {
      if (!this.backLink) return;
      const href = computeOriginalHref(this.view, this.entry, this.gameId, this.moduleUrl);
      this.backLink.href = href;
      this.backLink.title = '切回原版：' + href;
    };
    const hall = doc.createElement('button');
    hall.type = 'button';
    hall.textContent = '大厅';
    hall.style.cssText =
      'color:#35e0ff;background:transparent;border:1px solid rgba(53,224,255,.6);border-radius:999px;' +
      'padding:0 5px;line-height:11px;cursor:pointer;font:inherit;pointer-events:auto;';
    hall.addEventListener('click', () => {
      try {
        window.parent.postMessage({ type: 'lowpoly:exit' }, window.location.origin);
      } catch { /* 独立打开时无父页面 */ }
    });
    badge.appendChild(label);
    badge.appendChild(back);
    badge.appendChild(hall);
    (doc.body || doc.documentElement).appendChild(badge);
    this.badge = badge;
    this.loadMetadata();
  }

  async loadMetadata() {
    const view = this.view;
    const base = this.baseUrl;
    if (!base || !view.fetch) return;
    try {
      const r = await view.fetch(new URL('overrides.json', base).href);
      if (r && r.ok) {
        const ov = await r.json();
        if (ov && typeof ov === 'object' && !Array.isArray(ov)) {
          const next = Object.assign({}, ov, (view.__AUDIT_UI_OVERRIDES__ && typeof view.__AUDIT_UI_OVERRIDES__ === 'object') ? view.__AUDIT_UI_OVERRIDES__ : {});
          this.overrides = next;
          this.markDirty();
        }
      }
    } catch { /* overrides.json 读取失败时保持默认 */ }
    try {
      const r = await view.fetch(new URL('../scene.json', base).href);
      if (r && r.ok) {
        const s = await r.json();
        if (s && typeof s === 'object') {
          const id = (typeof s.gameId === 'string' && s.gameId.trim()) ? s.gameId.trim() : ((typeof s.id === 'string' && s.id.trim()) ? s.id.trim() : '');
          if (id) this.gameId = id;
          if (typeof s.entry === 'string' && s.entry.trim()) this.entry = s.entry.trim().replace(/^\/+/, '');
          if (typeof this.updateOriginalLink === 'function') this.updateOriginalLink();
        }
      }
    } catch { /* scene.json 读取失败时保持 URL 推导默认值 */ }
  }

  applyAttrDiff(attr, prevArr, nextArr) {
    const { toRemove, toAdd } = computeAttrDiff(prevArr, nextArr);
    for (const el of toRemove) { try { el.removeAttribute(attr); } catch { /* noop */ } }
    for (const el of toAdd) {
      try { if (el.getAttribute(attr) === null) el.setAttribute(attr, ''); } catch { /* noop */ }
    }
    return nextArr.slice();
  }

  syncKeepAttrs(keepColorMap) {
    const doc = this.doc;
    const view = this.view;
    const nextAttrs = new Map();
    const keepRules = [];
    for (const [el, col] of keepColorMap) {
      if (!col) continue;
      let id = this.keepIds.get(el);
      if (id === undefined) {
        id = this.nextKeepId;
        this.nextKeepId += 1;
        this.keepIds.set(el, id);
      }
      const attr = `data-au-k${id}`;
      try {
        const cs = view.getComputedStyle(el);
        const isGradientText = (cs.backgroundClip || cs.webkitBackgroundClip) === 'text';
        const css = isGradientText
          ? `[${attr}]{-webkit-text-fill-color:transparent!important}`
          : `[${attr}]{color:${col}!important;-webkit-text-fill-color:${col}!important}`;
        nextAttrs.set(attr, { el, css });
        keepRules.push(css);
      } catch { /* noop */ }
    }
    for (const [attr, info] of this.activeKeepAttrs) {
      const next = nextAttrs.get(attr);
      if (!next || next.el !== info.el) {
        try { info.el.removeAttribute(attr); } catch { /* noop */ }
      }
    }
    for (const [attr, info] of nextAttrs) {
      try { if (info.el.getAttribute(attr) !== '1') info.el.setAttribute(attr, '1'); } catch { /* noop */ }
    }
    this.activeKeepAttrs = nextAttrs;
    const keepCss = keepRules.join('\n');
    if (this.keepStyle && this.keepStyle.textContent !== keepCss) this.keepStyle.textContent = keepCss;
  }

  restorePromoted(entry) {
    if (!entry || !entry.el) return;
    const el = entry.el;
    try { el.removeAttribute(MARK_MODAL); } catch { /* noop */ }
    try {
      if (entry.prevPosition === null || entry.prevPosition === '') el.style.removeProperty('position');
      else el.style.position = entry.prevPosition;
    } catch { /* noop */ }
  }

  syncModalPromotion(modals) {
    const nextSet = new Set(modals || []);
    for (const [el, entry] of Array.from(this.promoted.entries())) {
      if (!nextSet.has(el) || !el.isConnected) {
        this.restorePromoted(entry);
        this.promoted.delete(el);
      }
    }
    for (const el of nextSet) {
      try {
        const existing = this.promoted.get(el);
        if (!existing) {
          const prevPosition = el.style.getPropertyValue('position') || null;
          const cs = this.view.getComputedStyle(el);
          if (cs && cs.position === 'static') el.style.position = 'relative';
          this.promoted.set(el, { el, prevPosition });
        }
        if (el.getAttribute(MARK_MODAL) !== '1') el.setAttribute(MARK_MODAL, '1');
      } catch { /* noop */ }
    }
  }

  restorePromotedTop(entry) {
    if (!entry || !entry.el) return;
    const el = entry.el;
    try { el.removeAttribute(MARK_TOP); } catch { /* noop */ }
    try {
      if (entry.prevPosition === null || entry.prevPosition === '') el.style.removeProperty('position');
      else el.style.position = entry.prevPosition;
    } catch { /* noop */ }
  }

  syncTopPromotion(topItems, modalItems) {
    const modalSet = modalItems instanceof Set ? modalItems : new Set(modalItems || []);
    const nextSet = new Set();
    for (const el of topItems || []) {
      if (el && el.isConnected !== false && !modalSet.has(el)) nextSet.add(el);
    }
    for (const [el, entry] of Array.from(this.promotedTop.entries())) {
      if (!nextSet.has(el) || el.isConnected === false) {
        this.restorePromotedTop(entry);
        this.promotedTop.delete(el);
      }
    }
    for (const el of nextSet) {
      try {
        const existing = this.promotedTop.get(el);
        if (!existing) {
          const prevPosition = el.style.getPropertyValue('position') || null;
          const cs = this.view.getComputedStyle(el);
          if (cs && cs.position === 'static') el.style.position = 'relative';
          this.promotedTop.set(el, { el, prevPosition });
        }
        if (el.getAttribute(MARK_TOP) !== '1') el.setAttribute(MARK_TOP, '1');
      } catch { /* noop */ }
    }
  }

  positionBadge() {
    const badge = this.badge;
    if (!badge || !badge.getBoundingClientRect) return;
    const view = this.view;
    const doc = this.doc;
    const br = badge.getBoundingClientRect();
    const bw = br.width || 200;
    const bh = br.height || 22;
    const obstacles = [];
    let list = [];
    try { list = doc.querySelectorAll('button, a, [role="button"], input, [tabindex]'); } catch { list = []; }
    for (let i = 0; i < list.length; i += 1) {
      const el = list[i];
      if (this.isOwnNode(el)) continue;
      let cs;
      try { cs = view.getComputedStyle(el); } catch { continue; }
      if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0.1) continue;
      const r = el.getBoundingClientRect();
      if (!r || r.width * r.height <= 20) continue;
      let anc = el.parentElement;
      let hiddenAnc = false;
      while (anc && anc !== doc.documentElement) {
        let acs = null;
        try { acs = view.getComputedStyle(anc); } catch { acs = null; }
        if (acs && (acs.display === 'none' || acs.visibility === 'hidden' || parseFloat(acs.opacity || '1') <= 0.05)) { hiddenAnc = true; break; }
        anc = anc.parentElement;
      }
      if (hiddenAnc) continue;
      obstacles.push([r.left, r.top, r.width, r.height]);
    }
    const pick = pickBadgePlacement({ width: bw, height: bh }, { width: view.innerWidth, height: view.innerHeight }, obstacles);
    this.badgeCorner = pick.corner;
    const st = pick.style;
    if (badge.style.left !== st.left) badge.style.left = st.left;
    if (badge.style.right !== st.right) badge.style.right = st.right;
    if (badge.style.top !== st.top) badge.style.top = st.top;
    if (badge.style.bottom !== st.bottom) badge.style.bottom = st.bottom;
  }

  clearMarks() {
    for (const el of this.markedB) { try { el.removeAttribute(MARK_B); } catch { /* noop */ } }
    for (const el of this.markedT) { try { el.removeAttribute(MARK_T); } catch { /* noop */ } }
    for (const el of this.markedKeep || []) { try { el.removeAttribute(MARK_KEEP); } catch { /* noop */ } }
    this.markedB = [];
    this.markedT = [];
    this.markedKeep = [];
    for (const [, entry] of this.promoted) this.restorePromoted(entry);
    this.promoted.clear();
    for (const [, entry] of this.promotedTop) this.restorePromotedTop(entry);
    this.promotedTop.clear();
    for (const [attr, info] of this.activeKeepAttrs || []) {
      try { info.el.removeAttribute(attr); } catch { /* noop */ }
    }
    this.activeKeepAttrs = new Map();
    if (this.keepStyle) this.keepStyle.textContent = '';
  }

  setSnapshotBlock(active) {
    const st = this.snapshotStyle;
    if (!st) return;
    const next = active ? SNAP_BLOCK_CSS : '';
    if (st.textContent !== next) st.textContent = next;
  }

  setHideRulesEnabled(enabled) {
    const hs = this.hideStyle;
    if (hs && hs.disabled === enabled) hs.disabled = !enabled;
  }

  snapshotAndDraw() {
    if (this.inSnapshot) return;
    this.inSnapshot = true;
    this.snapshotCount += 1;
    try {
      const doc = this.doc;
      this.setHideRulesEnabled(false);
      let frame;
      let renderedText;
      try {
        frame = collectFrameData(doc, this.overrides);
        this.lastFrame = frame;
        const hasScrimModal = (frame.modals || []).some((m) => {
          try {
            const cs = this.view.getComputedStyle(m);
            const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
            return bf && bf !== 'none';
          } catch { return false; }
        });
        frame.hasScrimModal = hasScrimModal;
        // 毛玻璃模态存在时清空非模态 topSet 提升，使 canvas 上 WebGL 盒与文字整体位于默认 DOM 之上且同处模态模糊采样根。
        const effectiveTop = frame.topSet;
        this.syncModalPromotion(frame.modals);
        this.syncTopPromotion(effectiveTop, frame.modals);
        // 单 canvas 放在 data-au-top（2147483001）之后或 <2147483000 区间时，确保 canvas 自身 z 高于所有普通 DOM。
        const targetZ = hasScrimModal ? '2147482999' : '2147483000';
        if (this.canvas.style.zIndex !== targetZ) this.canvas.style.zIndex = targetZ;
        // 毛玻璃模态下文字与盒子同画在一张 canvas 上，不能被 topSet 原生背景盖住（已清空）；非模态时 canvas 在 DOM 末尾同 z 居顶。
        renderedText = buildRenderedText(doc, frame.webglSegments, frame.domSegments, frame.modals);
      } finally {
        this.setHideRulesEnabled(true);
      }

      this.syncKeepAttrs(frame.keepColorMap);

      // 预建字形并上传纹理（文字图集绑定到 textGl）
      const runResults = frame.webglSegments.map((seg) => buildTextRun(seg, this.textAtlas, this.overrides));
      this.textAtlas.flush();

      const gl = this.gl;
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.disable(gl.DEPTH_TEST);

      let drawCalls = 0;
      let drawnBoxes = 0;
      let drawnTextRuns = 0;
      let drawnGlyphs = 0;

      const sortedBoxes = frame.boxes.slice().sort((a, b) => (b.rect[2] * b.rect[3]) - (a.rect[2] * a.rect[3]));
      let boxBatch = emptyBatch();
      const drawRadialItem = (rItem) => {
        const rl = this.radialLocs;
        const p = rItem.params;
        gl.useProgram(this.radialProg);
        gl.uniform2f(rl.viewport, this.canvas.width, this.canvas.height);
        gl.uniform2f(rl.center, p.center[0], p.center[1]);
        gl.uniform2f(rl.radii, p.radii[0], p.radii[1]);
        gl.uniform1i(rl.stopCount, p.stopCount);
        const pos8 = new Float32Array(8); const px8 = new Float32Array(8); const col32 = new Float32Array(32);
        for (let si = 0; si < 8; si += 1) {
          const s = p.stopPos[si] !== undefined ? si : p.stopCount - 1;
          pos8[si] = p.stopPos[s];
          px8[si] = p.stopPx[s];
          const cc = p.stopCol[s];
          col32[si * 4] = cc[0]; col32[si * 4 + 1] = cc[1]; col32[si * 4 + 2] = cc[2]; col32[si * 4 + 3] = cc[3];
        }
        gl.uniform1fv(rl.stopPos, pos8);
        gl.uniform1fv(rl.stopPx, px8);
        gl.uniform4fv(rl.stopCol, col32);
        drawCalls += uploadAndDraw(gl, rItem.batch, rl, this.dpr, this.vbo);
      };
      const flushBoxBatch = () => {
        if (!boxBatch.pos.length) return;
        gl.useProgram(this.boxProg);
        gl.uniform2f(this.boxLocs.viewport, this.canvas.width, this.canvas.height);
        drawCalls += uploadAndDraw(gl, boxBatch, this.boxLocs, this.dpr, this.vbo);
        boxBatch = emptyBatch();
      };
      for (const item of sortedBoxes) {
        const quads = buildBoxQuads(item);
        if (!quads.length) continue;
        for (const q of quads) {
          if (q && q.radial) {
            flushBoxBatch();
            drawRadialItem(q);
          } else {
            mergeBatch(boxBatch, q);
          }
        }
        drawnBoxes += 1;
      }
      flushBoxBatch();

      // 文字在同一 canvas 上紧随背景盒之后绘制（同批内文字在盒子之上，无需二次 clear）。
      const tgl = this.gl;
      const tCanvas = this.canvas;
      tgl.viewport(0, 0, tCanvas.width, tCanvas.height);
      tgl.useProgram(this.texProg);
      tgl.uniform2f(this.texLocs.viewport, tCanvas.width, tCanvas.height);
      tgl.uniform1i(this.texLocs.tex, 0);
      tgl.activeTexture(tgl.TEXTURE0);
      const mergedByPage = new Map();
      for (let i = 0; i < runResults.length; i += 1) {
        const res = runResults[i];
        if (!res.glyphs) continue;
        drawnTextRuns += 1;
        drawnGlyphs += res.glyphs;
        for (const [page, batch] of res.batches) {
          if (!mergedByPage.has(page)) mergedByPage.set(page, emptyBatch());
          mergeBatch(mergedByPage.get(page), batch);
        }
      }
      for (const [page, batch] of mergedByPage) {
        tgl.bindTexture(tgl.TEXTURE_2D, page.tex);
        drawCalls += uploadAndDraw(tgl, batch, this.texLocs, this.dpr, this.textVbo || this.vbo);
      }

      // 同帧末尾差分打隐藏标记（持续标记元素零 DOM 写，浏览器只绘制最终合成态）
      this.markedB = this.applyAttrDiff(MARK_B, this.markedB, frame.markB);
      this.markedT = this.applyAttrDiff(MARK_T, this.markedT, frame.markT);

      this.syncModalPromotion(frame.modals);
      this.syncTopPromotion(frame.topSet, frame.modals);
      this.positionBadge();

      this.stats = { drawnBoxes, drawnTextRuns, drawnGlyphs, drawCalls };
      this.renderedText = renderedText || [];
      this.firstFrameDone = true;
      this.publishSample(false);
      this.publishAdapter();
      this.view.__auditReady = true;
    } finally {
      this.setHideRulesEnabled(true);
      this.inSnapshot = false;
    }
  }

  publishAdapter() {
    this.view.__auditAdapter = {
      ready: this.firstFrameDone === true,
      mode: MODE,
      drawnBoxes: this.stats.drawnBoxes,
      drawnTextRuns: this.stats.drawnTextRuns,
      drawnGlyphs: this.stats.drawnGlyphs,
      drawCalls: this.stats.drawCalls,
      nonBlankSample: this.sampleCache,
      transformStrategy: this.transformStrategy,
      renderedText: this.renderedText,
      occludedTextCount: this.renderedText.filter((r) => r && r.occluded === true).length,
      snapshotCount: this.snapshotCount,
      getRenderedText: () => this.renderedText.slice(),
      refresh: () => { this.snapshotAndDraw(); },
    };
  }

  publishSample(force) {
    const now = Date.now();
    if (!force && this.sampleCache && now - this.sampleAt < 2000) return;
    this.sampleCache = this.sampleNonBlank();
    this.sampleAt = now;
  }

  sampleNonBlank() {
    try {
      const c = this.canvas;
      const w = c.width;
      const h = c.height;
      if (!w || !h) return { alphaPixelRatio: 0, textAlphaPixelRatio: 0, sampled: 0, nonClear: 0 };
      const stepX = Math.max(1, Math.floor(w / 160));
      const stepY = Math.max(1, Math.floor(h / 160));
      const cols = Math.ceil(w / stepX);
      const rows = Math.ceil(h / stepY);
      const rowBuf = new Uint8Array(w * 4);
      const readRatio = (gl, canvas) => {
        if (!gl || !canvas || !canvas.width || !canvas.height) return 0;
        let sampled = 0; let nonClear = 0;
        for (let r = 0; r < rows; r += 1) {
          const y = Math.min(canvas.height - 1, r * stepY);
          gl.readPixels(0, y, canvas.width, 1, gl.RGBA, gl.UNSIGNED_BYTE, rowBuf);
          for (let cIdx = 0; cIdx < cols; cIdx += 1) {
            const x = Math.min(canvas.width - 1, cIdx * stepX);
            sampled += 1;
            if (rowBuf[x * 4 + 3] > 4) nonClear += 1;
          }
        }
        return sampled ? nonClear / sampled : 0;
      };
      const boxRatio = readRatio(this.gl, c);
      const textRatio = boxRatio;
      const nonClear = Math.round((Math.max(boxRatio, textRatio)) * cols * rows);
      return { alphaPixelRatio: Math.max(boxRatio, textRatio), boxAlphaPixelRatio: boxRatio, textAlphaPixelRatio: textRatio, sampled: cols * rows, nonClear };
    } catch (err) {
      return { alphaPixelRatio: 0, sampled: 0, nonClear: 0, error: String(err && err.message ? err.message : err) };
    }
  }

  isOwnNode(target) {
    let n = target;
    while (n) {
      if (n === this.canvas || n === this.textCanvas || n === this.badge || n === this.styleEl || n === this.keepStyle || n === this.hideStyle || n === this.snapshotStyle) return true;
      if (n.nodeType === 1 && (n.id === CANVAS_ID || n.id === TEXT_CANVAS_ID || n.id === BADGE_ID || n.id === STYLE_ID || n.id === KEEP_STYLE_ID || n.id === HIDE_STYLE_ID || n.id === SNAP_STYLE_ID)) return true;
      n = n.parentNode;
    }
    return false;
  }

  isOwnMutation(rec) {
    if (!rec) return true;
    if (this.isOwnNode(rec.target)) return true;
    const t = rec.target;
    if (t && t.nodeType === 1 && typeof t.closest === 'function') {
      try { if (t.closest('#' + BADGE_ID + ', #' + CANVAS_ID)) return true; } catch { /* noop */ }
    }
    if (rec.type === 'attributes' && String(rec.attributeName || '').startsWith('data-au-')) return true;
    if (rec.type === 'childList') {
      const added = Array.from(rec.addedNodes || []);
      const removed = Array.from(rec.removedNodes || []);
      if (added.length || removed.length) {
        return added.every((n) => this.isOwnNode(n)) && removed.every((n) => this.isOwnNode(n));
      }
    }
    return false;
  }

  markDirty() {
    this.dirty = true;
    this.activeUntil = Math.max(this.activeUntil, Date.now() + 900);
    this.activeFramesRemaining = Math.max(Number(this.activeFramesRemaining) || 0, 12);
    if (!this.rafId) this.scheduleFrame();
  }

  scheduleFrame() {
    if (this.rafId) return;
    this.rafId = this.view.requestAnimationFrame(() => {
      this.rafId = 0;
      let finiteAnim = hasRunningFiniteAnimations(this.doc);
      const shouldRun = () => shouldRunActiveFrame({
        dirty: this.dirty,
        nowMs: Date.now(),
        activeUntilMs: this.activeUntil,
        activeFramesRemaining: this.activeFramesRemaining,
        animFollowFramesRemaining: this.animFollowFramesRemaining,
        hasFiniteAnimations: finiteAnim,
      });
      if (!shouldRun()) return;
      this.dirty = false;
      if (this.activeFramesRemaining > 0) this.activeFramesRemaining -= 1;
      if (finiteAnim) {
        if (this.animFollowFramesRemaining > 0) this.animFollowFramesRemaining -= 1;
        if (this.animFollowFramesRemaining > 0) this.activeFramesRemaining = Math.max(this.activeFramesRemaining, 30);
      }
      try {
        this.snapshotAndDraw();
      } catch (err) {
        console.warn('[audit-overlay] 快照绘制失败：', err);
      }
      finiteAnim = hasRunningFiniteAnimations(this.doc);
      if (shouldRun()) this.scheduleFrame();
    });
  }
}

export function resolveOriginalUrl(moduleUrl, gameId, entry) {
  const e = String(entry || 'index.html').replace(/^\/+/, '') || 'index.html';
  return new URL('../../../games/' + String(gameId || '') + '/' + e, String(moduleUrl || '')).href;
}

function resolveGameId(view, moduleUrl) {
  try {
    if (view && view.__auditGameId) return String(view.__auditGameId);
    const m = String(moduleUrl || OVERLAY_MODULE_URL || '').match(/\/audit\/([^/]+)\/__audit\//);
    if (m) return m[1];
    const m2 = String((view && view.location && view.location.pathname) || '').match(/\/audit\/([^/]+)\//);
    if (m2) return m2[1];
  } catch { /* fallback */ }
  return '';
}

function computeOriginalHref(view, entryOverride, gameId, moduleUrl) {
  try {
    const entry = String(entryOverride || (view && view.__auditEntry) || 'index.html').replace(/^\/+/, '');
    const id = gameId || resolveGameId(view, moduleUrl);
    const mod = moduleUrl || OVERLAY_MODULE_URL;
    if (id && mod) return resolveOriginalUrl(mod, id, entry);
  } catch { /* fallback */ }
  return '../../games/';
}

export function bootOverlay(doc) {
  const view = (doc && doc.defaultView) || window;
  const overlay = new AuditOverlay(doc);
  try {
    overlay.init();
  } catch (err) {
    view.__auditAdapter = { ready: false, mode: MODE, error: String(err && err.message ? err.message : err) };
    view.__auditReady = false;
    try { console.warn('[audit-overlay] 初始化失败，已回退原 DOM：', err); } catch { /* noop */ }
    return null;
  }

  view.__auditOverlay = overlay;

  view.__auditSample = () => {
    overlay.publishSample(true);
    overlay.publishAdapter();
    return overlay.sampleCache;
  };

  const observer = new view.MutationObserver((records) => {
    let relevant = false;
    for (const rec of records) {
      if (overlay.isOwnMutation(rec)) continue;
      if (isFloaterMutationTarget(rec.target)) continue;
      relevant = true;
      break;
    }
    if (relevant) overlay.markDirty();
  });
  observer.observe(doc.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'open'],
  });

  view.addEventListener('resize', () => {
    overlay.dpr = Math.min(3, view.devicePixelRatio || 1);
    overlay.resizeBacking();
    overlay.markDirty();
  });
  view.addEventListener('scroll', () => overlay.markDirty(), true);
  view.addEventListener('pointermove', () => overlay.markDirty(), { passive: true });
  view.addEventListener('pointerover', () => overlay.markDirty(), { passive: true });

  try {
    overlay.dirty = false;
    overlay.snapshotAndDraw();
    // 首屏入场 CSS 动画窗口内持续跟帧（2.5s），之后静默，靠事件/MutationObserver 唤醒
    overlay.activeUntil = Date.now() + 2000;
    overlay.scheduleFrame();
  } catch (err) {
    console.warn('[audit-overlay] 首帧绘制失败：', err);
    overlay.markDirty();
  }
  return overlay;
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  const start = () => bootOverlay(document);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
}
