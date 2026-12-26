// Audit 浏览器适配版构建器：为指定游戏生成 site/audit/<id>/ 适配页。
//
// 用法（与总站 build-site.mjs 并行对接，参数名固定）：
//   node <auditDir>/tools/browser-adapter/build-game-adapter.mjs \
//     --game <id> --games-root <abs gamesRoot> --engine-root <abs auditDir> \
//     --out-root <abs site/audit> [--entry <entry.html>]
//   node ... --games <id1,id2> --games-root <...> --out-root <...>
//     [--engine-root <...>] [--entry <entry.html>（批量时对所有游戏生效，不推荐）]
//
// 参数：
//   --game <id>        单款构建（与 --games 二选一，必填其一）
//   --games <id1,id2>  批量构建（顺序逐款；每款打印一行 JSON）
//   --games-root <dir> 必填：games/ 根目录（其下直接是 <id>/lowpoly.json 与源码）
//   --engine-root <dir> audit 引擎根目录，缺省为本文件上两级（audit 根）
//   --out-root <dir>   必填：产物根目录（通常为 site/audit）
//   --entry <file>     缺省时读 <games-root>/<id>/lowpoly.json 的 entry，再缺省 index.html
//
// 产物：
//   <out-root>/engine/...                      共享运行时（静态 import 闭包原样复制 + 双 wasm）
//   <out-root>/<id>/index.html                 适配预览页（相对路径 import/fetch）
//   <out-root>/<id>/scene.json                 audit-adapter-scene/1（自定 schema）
// stdout 成功时每款打印一行单行 JSON：{"game":"<id>","ok":true,"out":"<路径>"}
// 失败非零退出，stderr 输出中文原因。构建不写入任何运行期时间，保证逐字节可复现。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readGameSourceManifest, toPosix } from '../m0/paths.mjs';
import { scanProject } from '../m0/template-scanner.mjs';
import { analyzeSkeleton } from '../m0/skeleton.mjs';
import { loadProductionCss } from '../m0/css-deps.mjs';

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ENGINE_ROOT = path.resolve(TOOL_DIR, '..', '..');

export const SCENE_SCHEMA = 'audit-adapter-scene/1';
export const ENGINE_ENTRIES = [
  'prototypes/mountir/mountir.mjs',
  'prototypes/mountir/font-metrics-provider.mjs',
];
export const ENGINE_WASMS = [
  { rel: 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', engineRel: 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm' },
  { rel: 'crates/audit-font-shaper/dist/audit_font_shaper.wasm', engineRel: 'crates/audit-font-shaper/dist/audit_font_shaper.wasm' },
];

const VIEW_W = 390;
const VIEW_H = 844;
const MAX_TEMPLATES = 6;
const MIN_TEMPLATES = 3;

function fail(message) {
  throw new Error(message);
}

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function assertValidGameId(id) {
  if (typeof id !== 'string' || !id.trim() || id !== id.trim()
    || id.includes('/') || id.includes('\\') || id === '.' || id === '..'
    || path.isAbsolute(id) || /[\0-\x1f\x7f]/.test(id)) {
    fail(`非法游戏 id：${JSON.stringify(id)}`);
  }
  return id;
}

function isPathInsideDir(dir, candidate) {
  const rel = path.relative(dir, candidate);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function joinInsideDir(dir, rel) {
  const absDir = path.resolve(dir);
  const abs = path.resolve(absDir, String(rel));
  return isPathInsideDir(absDir, abs) ? abs : null;
}

function readJsonIfExists(fileAbs) {
  if (!fs.existsSync(fileAbs)) return null;
  try {
    return JSON.parse(fs.readFileSync(fileAbs, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    fail(`配置文件无法解析：${toPosix(fileAbs)}（${err.message}）`);
    return null;
  }
}

function hashCodeUnit(text) {
  let h = 2166136261;
  const s = String(text);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}

function rgbToColor(r, g, b, a = 1) {
  return [clamp01(r / 255), clamp01(g / 255), clamp01(b / 255), clamp01(a)];
}

const NAMED_COLORS = {
  black: [0, 0, 0], white: [255, 255, 255], red: [255, 0, 0], green: [0, 128, 0],
  blue: [0, 0, 255], yellow: [255, 255, 0], cyan: [0, 255, 255], magenta: [255, 0, 255],
  orange: [255, 165, 0], purple: [128, 0, 128], gray: [128, 128, 128], grey: [128, 128, 128],
  silver: [192, 192, 192], gold: [255, 215, 0], pink: [255, 192, 203], transparent: [0, 0, 0, 0],
};

export function parseCssColor(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim().toLowerCase();
  if (!s) return null;
  if (Object.prototype.hasOwnProperty.call(NAMED_COLORS, s)) {
    const [r, g, b] = NAMED_COLORS[s];
    return rgbToColor(r, g, b, s === 'transparent' ? 0 : 1);
  }
  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/);
  if (hex) {
    const h = hex[1];
    if (h.length === 3) return rgbToColor(parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16));
    if (h.length === 4) return rgbToColor(parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16), parseInt(h[3] + h[3], 16) / 255);
    if (h.length === 6) return rgbToColor(parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16));
    return rgbToColor(parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), parseInt(h.slice(6, 8), 16) / 255);
  }
  const fn = s.match(/^rgba?\(([^)]+)\)$/);
  if (fn) {
    const parts = fn[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length >= 3) {
      const chan = (p) => (p.endsWith('%') ? (parseFloat(p) / 100) * 255 : Number.parseFloat(p));
      const alpha = parts.length >= 4 ? (parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : Number.parseFloat(parts[3])) : 1;
      const r = chan(parts[0]); const g = chan(parts[1]); const b = chan(parts[2]);
      if ([r, g, b, alpha].every((v) => Number.isFinite(v))) return rgbToColor(r, g, b, alpha);
    }
  }
  return null;
}

export function extractCssColors(value) {
  if (typeof value !== 'string') return [];
  const out = [];
  const patterns = [
    /#[0-9a-fA-F]{8}\b/g, /#[0-9a-fA-F]{6}\b/g, /#[0-9a-fA-F]{4}\b/g, /#[0-9a-fA-F]{3}\b/g,
    /rgba?\([^)]+\)/gi,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(value)) !== null) {
      const c = parseCssColor(m[0]);
      if (c) out.push(c);
    }
  }
  if (out.length === 0) {
    for (const name of Object.keys(NAMED_COLORS)) {
      if (new RegExp(`\\b${name}\\b`, 'i').test(value)) {
        const c = parseCssColor(name);
        if (c) out.push(c);
      }
    }
  }
  return out;
}

function hashPalette(seedText) {
  const h = hashCodeUnit(seedText);
  const hue1 = h % 360;
  const hue2 = (hue1 + 40 + (h % 80)) % 360;
  const base = hslToRgb(hue1, 0.55, 0.42);
  const dark = hslToRgb(hue1, 0.5, 0.22);
  const accent = hslToRgb(hue2, 0.85, 0.62);
  return { base, dark, accent };
}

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
  return [clamp01(f(hue + 1 / 3)), clamp01(f(hue)), clamp01(f(hue - 1 / 3)), 1];
}

function lighten(color, factor) {
  return color.map((v, i) => (i === 3 ? v : clamp01(v + (1 - v) * factor)));
}

function stableProgress(seedText) {
  return 0.25 + (hashCodeUnit(seedText) % 65) / 100;
}

// ---------------------------------------------------------------------------
// 静态 import 闭包
// ---------------------------------------------------------------------------

const IMPORT_SPEC_RE = /\bimport\s+(?:[\s\S]*?\s+from\s+)?(['"])([^'"]+)\1|\bexport\s+(?:\*|\{[^}]*\})\s+from\s+(['"])([^'"]+)\3|\bimport\s*\(\s*(['"])([^'"]+)\5\s*\)/g;

export function extractStaticSpecifiers(sourceText) {
  const specs = [];
  IMPORT_SPEC_RE.lastIndex = 0;
  let m;
  while ((m = IMPORT_SPEC_RE.exec(String(sourceText))) !== null) {
    const spec = m[2] !== undefined ? m[2] : (m[4] !== undefined ? m[4] : m[6]);
    if (spec !== undefined) specs.push(spec);
  }
  return specs;
}

export function collectEngineClosure(engineRoot) {
  const rootAbs = path.resolve(engineRoot);
  const files = new Map(); // engineRel(żeń) -> abs path
  const nonRelative = [];
  const queue = [];
  const seenAbs = new Set();
  const enqueue = (rel) => {
    const abs = joinInsideDir(rootAbs, rel);
    if (!abs) fail(`引擎入口越出根目录：${rel}`);
    if (!seenAbs.has(abs)) queue.push(abs);
  };
  for (const entry of ENGINE_ENTRIES) enqueue(entry);
  while (queue.length) {
    const abs = queue.shift();
    if (seenAbs.has(abs)) continue;
    seenAbs.add(abs);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      fail(`浏览器运行时模块缺失：${toPosix(path.relative(rootAbs, abs))}`);
    }
    const rel = toPosix(path.relative(rootAbs, abs));
    files.set(rel, abs);
    const text = fs.readFileSync(abs, 'utf8');
    for (const spec of extractStaticSpecifiers(text)) {
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const targetAbs = path.resolve(path.dirname(abs), spec);
        if (!isPathInsideDir(rootAbs, targetAbs)) {
          nonRelative.push({ from: rel, spec, reason: '越出引擎根目录' });
          continue;
        }
        if (!seenAbs.has(targetAbs)) queue.push(targetAbs);
      } else {
        nonRelative.push({ from: rel, spec, reason: '非相对说明符（浏览器运行分支不得触达）' });
      }
    }
  }
  nonRelative.sort((a, b) => codeUnitCompare(a.from, b.from) || codeUnitCompare(a.spec, b.spec));
  return { rootAbs, files, nonRelative };
}

export function copyEngineRuntime(engineRoot, outRoot) {
  const closure = collectEngineClosure(engineRoot);
  const engineOut = path.join(path.resolve(outRoot), 'engine');
  // 只先清自己登记的 engine 子目录，绝不动 out-root 下其它游戏目录。
  fs.rmSync(engineOut, { recursive: true, force: true });
  fs.mkdirSync(engineOut, { recursive: true });
  const copied = [];
  for (const rel of Array.from(closure.files.keys()).sort(codeUnitCompare)) {
    const srcAbs = closure.files.get(rel);
    const dstAbs = path.join(engineOut, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
    fs.copyFileSync(srcAbs, dstAbs);
    copied.push(rel);
  }
  const wasms = [];
  for (const w of ENGINE_WASMS) {
    const srcAbs = path.join(closure.rootAbs, ...w.rel.split('/'));
    if (!fs.existsSync(srcAbs)) fail(`引擎 wasm 缺失：${w.rel}`);
    const dstAbs = path.join(engineOut, ...w.engineRel.split('/'));
    fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
    fs.copyFileSync(srcAbs, dstAbs);
    wasms.push(w.engineRel);
  }
  return {
    engineOut,
    copiedFiles: copied,
    wasms,
    nonRelative: closure.nonRelative,
  };
}

// ---------------------------------------------------------------------------
// 游戏场景：从真实源码模板提取 mountir-bundle/1
// ---------------------------------------------------------------------------

function cleanSlotText(expr, fallbackIndex) {
  const e = String(expr || '').trim();
  if (!e) return `字段${fallbackIndex + 1}`;
  const literals = e.match(/'([^']*)'|"([^"]*)"/g);
  if (literals) {
    for (const lit of literals) {
      const inner = lit.slice(1, -1).trim();
      if (inner && inner.length <= 40 && !/[<>{}]/.test(inner)) return inner;
    }
  }
  const member = e.match(/\.([A-Za-z_$][\w$]*)\s*(?:\]|$|[^\w$])/);
  const tail = member ? member[1] : (e.match(/[A-Za-z_$][\w$]*\s*$/) || [null])[0];
  if (tail) return String(tail).trim().slice(0, 24) || `字段${fallbackIndex + 1}`;
  return `字段${fallbackIndex + 1}`;
}

function visibleTextOf(node, exprs, slotCounter) {
  const parts = [];
  const walk = (n) => {
    if (!n) return;
    if (n.tag === '#text') {
      const raw = String(n.text || '');
      let buf = '';
      const re = /__M0_EXPR_(\d+)__/g;
      let last = 0;
      let m;
      const flush = (piece) => { if (piece.trim()) parts.push(piece.trim()); };
      while ((m = re.exec(raw)) !== null) {
        flush(buf);
        buf = '';
        const ex = exprs[Number(m[1])];
        parts.push(cleanSlotText(ex ? ex.expr : '', slotCounter.value));
        slotCounter.value += 1;
        last = m.index + m[0].length;
      }
      flush(raw.slice(last));
      return;
    }
    for (const child of n.children || []) walk(child);
  };
  walk(node);
  return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 48);
}

function attrOf(node, name) {
  const a = (node.attrs || []).find((x) => x.nameLower === name);
  return a ? String(a.value || '') : '';
}

function classColorsFor(node, cssRulesByClass) {
  const classes = String((node.attrs || []).find((a) => a.nameLower === 'class')?.value || '')
    .split(/\s+/).map((s) => s.trim()).filter(Boolean);
  const inlineColors = extractCssColors(attrOf(node, 'style'));
  if (inlineColors.length) return inlineColors;
  for (const cls of classes) {
    const hit = cssRulesByClass.get(cls);
    if (hit && hit.length) return hit;
  }
  return [];
}

function buildCssClassColorMap(gameDir, manifest) {
  const map = new Map();
  try {
    const loaded = loadProductionCss(gameDir, manifest);
    for (const rule of loaded.rules || []) {
      const decls = rule.declarations || [];
      const colors = [];
      for (const propPriority of ['background-color', 'background', 'border-color', 'border', 'color']) {
        for (const d of decls) {
          if (d.prop === propPriority) {
            const cs = extractCssColors(d.value);
            if (cs.length) colors.push(...cs);
          }
        }
        if (colors.length) break;
      }
      if (!colors.length) continue;
      const classes = new Set();
      for (const sel of rule.parsedSelectors || []) {
        for (const c of sel.classes || []) classes.add(c);
        for (const comp of sel.compounds || []) for (const c of comp.classes || []) classes.add(c);
      }
      for (const cls of classes) {
        if (!map.has(cls)) map.set(cls, []);
        map.get(cls).push(...colors);
      }
    }
  } catch {
    // CSS 解析失败不阻断构建：颜色回退 hash 配色。
  }
  return map;
}

function isProgressLike(classes, styleText, tag) {
  const hay = `${classes.join(' ')} ${styleText}`;
  return tag === 'progress' || /progress|meter|bar|health|hp|energy|elixir|charge/i.test(hay);
}

function isBorderLike(classes, styleText) {
  const hay = `${classes.join(' ')} ${styleText}`;
  return /border|ring|frame|outline|selected|active/i.test(hay) && /class=|border|左右/.test(hay) ? true : /border|ring|frame|outline/i.test(hay);
}

function elementSize(tag, depth, index) {
  const tags = {
    div: [150, 84], section: [170, 96], article: [160, 92], li: [140, 44], ul: [320, 120],
    button: [140, 44], a: [120, 40], span: [90, 32], p: [200, 40], h1: [240, 48], h2: [220, 44],
    h3: [200, 40], h4: [180, 36], img: [96, 72], input: [160, 40], progress: [220, 20],
    header: [340, 64], footer: [340, 56], main: [340, 200], form: [320, 160],
  };
  const base = tags[tag] || [130, 56];
  const shrink = Math.max(0.45, 1 - depth * 0.12);
  return [Math.max(48, Math.round(base[0] * shrink)), Math.max(22, Math.round(base[1] * shrink))];
}

export function fragmentToTemplate(frag, cssClassColors, templateIndex) {
  const sk = analyzeSkeleton(frag);
  const tree = sk.tree;
  const exprs = frag.exprs || [];
  const palette = hashPalette(`${frag.templateSourceId}|${frag.rawSkeletonText.slice(0, 120)}`);
  const nodes = [];
  const slotCounter = { value: 0 };
  let nodeSeq = 0;
  const usedSlotNames = new Set();
  const uniqueSlotName = (base) => {
    let name = base;
    let n = 2;
    while (usedSlotNames.has(name)) { name = `${base}${n}`; n += 1; }
    usedSlotNames.add(name);
    return name;
  };

  const layout = (containerW, containerH) => {
    let cursorX = 12;
    let cursorY = 12;
    let rowH = 0;
    return (w, h) => {
      if (cursorX + w > containerW - 8 && cursorX > 12) { cursorX = 12; cursorY += rowH + 10; rowH = 0; }
      const box = [cursorX, cursorY, w, h];
      cursorX += w + 10;
      if (h > rowH) rowH = h;
      if (cursorY + h > containerH) cursorY = 12 + (VIEW_H % 120);
      return box;
    };
  };

  const visit = (node, depth, place) => {
    if (!node || node.tag === '#text' || node.tag === '#root') {
      for (const child of node ? (node.children || []) : []) visit(child, depth, place);
      return;
    }
    const tag = node.tag === '[dynamic]' ? 'div' : node.tag;
    if (tag === 'script' || tag === 'style' || tag === 'template') return;
    const classes = String((node.attrs || []).find((a) => a.nameLower === 'class')?.value || '')
      .split(/\s+/).map((s) => s.trim()).filter(Boolean);
    const styleText = attrOf(node, 'style');
    const colors = classColorsFor(node, cssClassColors);
    const fill = colors[0] || palette.base;
    const [w, h] = elementSize(tag, depth, nodeSeq);
    const box = place(w, h);
    const id = `n${nodeSeq}`;
    nodeSeq += 1;
    const text = visibleTextOf(node, exprs, slotCounter);
    const hasTextChild = (node.children || []).some((c) => c.tag === '#text' && String(c.text || '').trim());
    const progress = isProgressLike(classes, styleText, tag);

    if (progress) {
      const prog = stableProgress(`${frag.templateSourceId}:${id}`);
      nodes.push({
        id, kind: 'progress', box, radii: Math.min(10, Math.round(h / 2)),
        trackColor: [0.1, 0.14, 0.22, 1], fillColor: fill, progress: prog,
        slot: { name: uniqueSlotName('progress'), type: 'progress', initial: prog },
      });
    } else if (isBorderLike(classes, styleText) || /button|badge|pill|chip|tab/i.test(classes.join(' '))) {
      nodes.push({
        id, kind: 'ring', box, radii: Math.min(12, Math.round(h / 2)), insets: 2.5, color: fill,
      });
    } else if (tag === 'img' || /art|icon|image|thumb|avatar|portrait/i.test(classes.join(' '))) {
      nodes.push({
        id, kind: 'gradient', box, radii: 8,
        gradient: { angleDeg: 135, stops: [{ color: lighten(fill, 0.25), pos: 0 }, { color: palette.dark, pos: 1 }] },
      });
    } else {
      nodes.push({ id, kind: 'gradient', box, radii: 8, gradient: { angleDeg: 180, stops: [{ color: lighten(fill, 0.12), pos: 0 }, { color: palette.dark, pos: 1 }] } });
    }

    if (text && (hasTextChild || tag === 'button' || tag === 'a')) {
      const fontSize = h >= 44 ? 20 : 16;
      const maxChars = Math.max(1, Math.min(24, text.length));
      nodes.push({
        id: `${id}t`, kind: 'text', box: box.slice(), text,
        fontSize, charAdvance: Math.round(fontSize * 0.62), maxChars, align: 'center',
        textColor: [1, 1, 1, 1],
        slot: { name: uniqueSlotName('label'), type: 'text', fixedWidth: box[2] },
      });
    } else if (text && depth <= 1) {
      nodes.push({
        id: `${id}t`, kind: 'text', box: box.slice(), text,
        fontSize: 16, charAdvance: 10, maxChars: Math.max(1, Math.min(24, text.length)), align: 'left',
        textColor: [1, 1, 1, 1],
        slot: { name: uniqueSlotName('label'), fixedWidth: box[2] },
      });
    }

    const childPlace = layout(Math.max(120, box[2] - 16), Math.max(120, box[3] - 8));
    // 子节点布局坐标需落在父框内：用父框原点平移的局部放置器。
    let cx = box[0] + 8;
    let cy = box[1] + 8;
    let rowH = 0;
    const localPlace = (cw, ch) => {
      if (cx + cw > box[0] + box[2] - 4 && cx > box[0] + 8) { cx = box[0] + 8; cy += rowH + 6; rowH = 0; }
      const b = [cx, cy, cw, ch];
      cx += cw + 6;
      if (ch > rowH) rowH = ch;
      return b;
    };
    void childPlace;
    for (const child of node.children || []) {
      if (child.tag === '#text') continue;
      visit(child, depth + 1, localPlace);
    }
    void place;
  };

  const rootPlace = layout(VIEW_W, VIEW_H);
  for (const child of tree.children || []) {
    if (child.tag === '#text') continue;
    visit(child, 0, rootPlace);
  }
  if (nodes.length === 0) return null;
  const name = `tpl${templateIndex}`;
  return {
    name,
    templateId: `audit-adapter.${name}`,
    componentShapeKey: `audit-adapter/${name}/v1`,
    group: 'adapter',
    nodes,
  };
}

function fallbackScene(gameId, title) {
  const palette = hashPalette(gameId);
  const name = 'tpl0';
  const nodes = [
    { id: 'bg', kind: 'gradient', box: [0, 0, 390, 844], radii: 0, gradient: { angleDeg: 180, stops: [{ color: palette.dark, pos: 0 }, { color: [0.05, 0.07, 0.14, 1], pos: 1 }] } },
    { id: 'panel', kind: 'gradient', box: [16, 120, 358, 220], radii: 12, gradient: { angleDeg: 180, stops: [{ color: lighten(palette.base, 0.15), pos: 0 }, { color: palette.dark, pos: 1 }] } },
    { id: 'panelRing', kind: 'ring', box: [16, 120, 358, 220], radii: 12, insets: 2.5, color: palette.accent },
    { id: 'bar', kind: 'progress', box: [32, 280, 326, 18], radii: 9, trackColor: [0.1, 0.14, 0.22, 1], fillColor: palette.accent, progress: 0.55, slot: { name: 'progress', type: 'progress', initial: 0.55 } },
    { id: 'titleText', kind: 'text', box: [16, 52, 358, 44], text: `${title} · 适配预览基础场景`, fontSize: 20, charAdvance: 13, maxChars: 24, align: 'center', textColor: [1, 1, 1, 1], slot: { name: 'title', type: 'text', fixedWidth: 358 } },
    { id: 'hintText', kind: 'text', box: [32, 180, 326, 36], text: '未扫描到真实 UI 模板，使用基础场景', fontSize: 16, charAdvance: 10, maxChars: 24, align: 'center', textColor: [1, 1, 1, 1], slot: { name: 'hint', type: 'text', fixedWidth: 326 } },
  ];
  return { name, templateId: `audit-adapter.${name}`, componentShapeKey: 'audit-adapter/tpl0/v1', group: 'adapter', nodes };
}

export function buildSceneForGame({ gameId, title, gameDir, manifest }) {
  let fragments = [];
  let scanError = null;
  try {
    const fileEntries = [];
    for (const rel of manifest.candidateFiles || []) {
      const abs = joinInsideDir(gameDir, rel);
      if (abs && fs.existsSync(abs)) fileEntries.push({ file: rel, source: fs.readFileSync(abs, 'utf8').replace(/\r\n?/g, '\n') });
    }
    for (const sc of manifest.inlineScripts || []) {
      fileEntries.push({ file: `${sc.file}#script-${sc.index}`, source: String(sc.code || ''), lineOffset: sc.line - 1 });
    }
    if (fileEntries.length) {
      const scan = scanProject(fileEntries);
      fragments = scan.fragments || [];
    }
  } catch (err) {
    scanError = String(err && err.message ? err.message : err);
  }

  const cssClassColors = manifest ? buildCssClassColorMap(gameDir, manifest) : new Map();
  const scored = fragments
    .map((frag) => {
      let els = 0;
      try { els = analyzeSkeleton(frag).elementCount; } catch { els = 0; }
      return { frag, els, weight: els * Math.max(1, frag.staticOccurrenceCount || 1) };
    })
    .filter((x) => x.els > 0)
    .sort((a, b) => (b.weight - a.weight) || codeUnitCompare(a.frag.templateSourceId, b.frag.templateSourceId));

  const picked = [];
  const seenShape = new Set();
  for (const item of scored) {
    let shapeKey = '';
    try { shapeKey = analyzeSkeleton(item.frag).componentShapeKey; } catch { shapeKey = item.frag.templateSourceId; }
    if (seenShape.has(shapeKey) && picked.length >= MIN_TEMPLATES) continue;
    seenShape.add(shapeKey);
    picked.push(item.frag);
    if (picked.length >= MAX_TEMPLATES) break;
  }

  const templates = [];
  const sources = [];
  for (let i = 0; i < picked.length; i += 1) {
    const tpl = fragmentToTemplate(picked[i], cssClassColors, templates.length);
    if (tpl) {
      templates.push(tpl);
      sources.push({ template: tpl.name, file: picked[i].file, line: picked[i].startLine, fragmentKind: picked[i].fragmentKind, templateSourceId: picked[i].templateSourceId });
    }
  }

  let fallbackUsed = false;
  if (templates.length === 0) {
    fallbackUsed = true;
    templates.push(fallbackScene(gameId, title));
  }

  const bundle = {
    format: 'mountir-bundle/1',
    bundleId: `audit-adapter-${gameId}`,
    templates,
  };
  const instances = [];
  templates.forEach((tpl, ti) => {
    const cols = 2;
    const x = 16 + (ti % cols) * 182;
    const y = 110 + Math.floor(ti / cols) * 250;
    instances.push({ template: tpl.name, key: `${tpl.name}-${ti}`, x, y, offsetX: 0, offsetY: 0, group: 'adapter', slots: defaultSlotsForTemplate(tpl) });
  });

  return {
    bundle,
    instances,
    meta: {
      source: fallbackUsed ? 'fallback-basic-scene' : 'm0-template-scan',
      fallbackUsed,
      scannedFragmentCount: fragments.length,
      pickedTemplateCount: templates.length,
      sources,
      scanError,
      note: fallbackUsed
        ? '未扫描到可用真实 UI 模板，使用游戏名/入口生成的基础场景（标记 fallback）'
        : '由 M0a template-scanner 静态扫描真实源码模板并确定性映射为 mountir-bundle/1 节点',
    },
  };
}

function defaultSlotsForTemplate(tpl) {
  const slots = {};
  for (const node of tpl.nodes || []) {
    const list = [];
    if (node.slot) list.push(node.slot);
    if (Array.isArray(node.slots)) list.push(...node.slots);
    for (const s of list) {
      if (!s || !s.name) continue;
      if (s.type === 'progress') slots[s.name] = typeof s.initial === 'number' ? s.initial : (node.progress ?? 0.5);
      else if (s.type === 'visibility') slots[s.name] = s.initial !== undefined ? Boolean(s.initial) : true;
      else if (s.type === 'text') slots[s.name] = node.text || '';
    }
  }
  return slots;
}

// ---------------------------------------------------------------------------
// 页面生成
// ---------------------------------------------------------------------------

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function renderIndexHtml({ gameId, title, entry }) {
  const originalHref = `../../games/${gameId}/${entry}`;
  const displayTitle = escapeHtml(title || gameId);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="icon" href="data:," />
<title>Audit 适配预览 · ${displayTitle}</title>
<style>
  html, body { margin: 0; padding: 0; background: #0b1220; color: #e6eefc; font-family: system-ui, "Microsoft YaHei", sans-serif; overflow: hidden; }
  #gl { display: block; position: fixed; left: 0; top: 0; }
  #bar {
    position: fixed; left: 0; right: 0; top: 0; z-index: 10;
    display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
    padding: 8px 14px; background: rgba(8, 14, 28, 0.82); border-bottom: 1px solid rgba(53, 224, 255, 0.35);
    box-sizing: border-box;
  }
  #bar .title { font-size: 15px; font-weight: 700; color: #fff; }
  #bar .title .accent { color: #35e0ff; }
  #bar .sub { font-size: 12px; color: #9fb3cc; }
  #bar .spacer { flex: 1 1 auto; }
  #bar a, #bar button {
    font-size: 13px; color: #0b1220; background: #35e0ff; border: 1px solid #35e0ff;
    border-radius: 999px; padding: 5px 12px; text-decoration: none; cursor: pointer; font-family: inherit;
  }
  #bar button.secondary { background: transparent; color: #35e0ff; }
  #err {
    position: fixed; left: 12px; right: 12px; top: 64px; z-index: 20; display: none;
    background: #3a0d12; color: #ffd7d7; border: 1px solid #ff5a6e; border-radius: 8px;
    padding: 12px 16px; font-size: 14px; line-height: 1.6;
  }
  #hint {
    position: fixed; left: 12px; bottom: 12px; z-index: 10; display: none;
    background: rgba(8, 14, 28, 0.85); color: #cfe6ff; border: 1px solid rgba(53, 224, 255, 0.4);
    border-radius: 8px; padding: 8px 12px; font-size: 13px;
  }
</style>
</head>
<body>
<canvas id="gl"></canvas>
<div id="bar">
  <span class="title">Audit 适配预览 · <span class="accent">${displayTitle}</span></span>
  <span class="sub">own-rust 布局内核 + WebGL2 · 组件模板渲染预览（玩法交互未接入）</span>
  <span class="spacer"></span>
  <a id="backOriginal" href="${escapeHtml(originalHref)}">切回原版</a>
  <button id="backHall" class="secondary" type="button">返回游戏厅</button>
</div>
<div id="err" role="alert"></div>
<div id="hint"></div>
<script>
  window.__auditAdapter = { ready: false, gameId: ${JSON.stringify(gameId)} };
  window.__auditShowError = function (err) {
    var msg = String((err && err.stack) || err);
    window.__auditAdapter = { ready: false, gameId: ${JSON.stringify(gameId)}, error: msg };
    window.__auditReady = false;
    var el = document.getElementById('err');
    if (el) { el.textContent = 'Audit 适配预览加载失败：' + msg; el.style.display = 'block'; }
    console.error('[audit-adapter]', err);
  };
  window.addEventListener('error', function (e) {
    if (!window.__auditReady) window.__auditShowError((e && e.error) || (e && e.message) || e);
  });
  window.addEventListener('unhandledrejection', function (e) {
    if (!window.__auditReady) window.__auditShowError((e && e.reason) || e);
  });
  document.getElementById('backHall').addEventListener('click', function () {
    try {
      window.parent.postMessage({ type: 'lowpoly:exit' }, window.location.origin);
    } catch (e) { /* 独立打开时无父页面，降级为提示 */ }
    var hint = document.getElementById('hint');
    hint.textContent = '已请求返回游戏厅（如独立打开本页，请从游戏厅重新进入）';
    hint.style.display = 'block';
  });
</script>
<script type="module">
import { createMountIRPageApi } from '../engine/prototypes/mountir/mountir.mjs';
import { createTextMeasurementProvider } from '../engine/prototypes/mountir/font-metrics-provider.mjs';

const GAME_ID = ${JSON.stringify(gameId)};

function showError(err) {
  const msg = String((err && err.stack) || err);
  window.__auditAdapter = { ready: false, gameId: GAME_ID, error: msg };
  window.__auditReady = false;
  const el = document.getElementById('err');
  if (el) {
    el.textContent = 'Audit 适配预览加载失败：' + msg;
    el.style.display = 'block';
  }
  console.error('[audit-adapter]', err);
}

function sampleNonBlank(gl, canvas) {
  try {
    gl.finish();
    const w = canvas.width;
    const h = canvas.height;
    if (!w || !h) return { nonBlankRatio: 0, sampled: 0, nonBackground: 0 };
    const buf = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    let sampled = 0;
    let nonBackground = 0;
    const step = 7;
    for (let y = 0; y < h; y += step) {
      for (let x = 0; x < w; x += step) {
        const i = (y * w + x) * 4;
        const r = buf[i]; const g = buf[i + 1]; const b = buf[i + 2]; const a = buf[i + 3];
        sampled += 1;
        const isClear = Math.abs(r - 13) <= 12 && Math.abs(g - 20) <= 12 && Math.abs(b - 38) <= 12;
        if (a > 0 && !isClear) nonBackground += 1;
      }
    }
    return { nonBlankRatio: sampled ? nonBackground / sampled : 0, sampled, nonBackground };
  } catch (e) {
    return { nonBlankRatio: 0, sampled: 0, nonBackground: 0, error: String(e) };
  }
}

async function boot() {
  const canvas = document.getElementById('gl');
  const kernelWasmUrl = new URL('../engine/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', location.href);
  const wasmResp = await fetch(kernelWasmUrl);
  if (!wasmResp.ok) throw new Error('布局内核 wasm 加载失败：HTTP ' + wasmResp.status);
  const kernelWasmBytes = new Uint8Array(await wasmResp.arrayBuffer());
  const textProvider = createTextMeasurementProvider({ mode: 'synthetic', fontSizePx: 24, digitAdvance: 14, colonAdvance: 7, defaultAdvance: 12 });
  const bootPrewarmStartedAt = performance.now();
  const harness = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes,
    textProvider,
    bootPrewarmStartedAt,
    bootPrewarmStages: { 'module-load': 0 },
    moduleLoadStartSource: 'module-body-fallback',
    canvas,
    width: window.innerWidth,
    height: window.innerHeight,
  });
  await harness.ready;
  const sceneResp = await fetch('./scene.json', { cache: 'no-cache' });
  if (!sceneResp.ok) throw new Error('场景数据加载失败：HTTP ' + sceneResp.status);
  const scene = await sceneResp.json();
  const bundle = scene.bundle;
  const instances = scene.instances || [];
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  function mountCurrent(reason) {
    canvas.width = Math.round(window.innerWidth * dpr);
    canvas.height = Math.round(window.innerHeight * dpr);
    canvas.style.width = window.innerWidth + 'px';
    canvas.style.height = window.innerHeight + 'px';
    const width = Math.max(320, window.innerWidth);
    const height = Math.max(320, window.innerHeight);
    return harness.mountIR(bundle, instances, { dpr, width, height });
  }
  let mountResult = mountCurrent('boot');
  window.__mountIR = harness;
  const gl = harness.renderer && harness.renderer.gl ? harness.renderer.gl : canvas.getContext('webgl2', { preserveDrawingBuffer: true });
  const nonBlankSample = sampleNonBlank(gl, canvas);
  window.__auditAdapter = {
    ready: true,
    gameId: GAME_ID,
    kernelMode: 'own-rust',
    instanceCount: instances.length,
    templateCount: bundle && bundle.templates ? bundle.templates.length : 0,
    mountResult: {
      ok: mountResult && mountResult.ok,
      handleCount: mountResult && mountResult.handleCount,
      handlesByKey: mountResult && mountResult.handlesByKey ? Object.keys(mountResult.handlesByKey) : [],
      inventory: mountResult && mountResult.info ? mountResult.info.inventory : null,
      viewport: mountResult && mountResult.info ? mountResult.info.viewport : null,
    },
    nonBlankSample,
  };
  window.__auditReady = true;
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      try {
        mountResult = mountCurrent('resize');
        const sample = sampleNonBlank(gl, canvas);
        if (window.__auditAdapter && window.__auditAdapter.ready) {
          window.__auditAdapter.nonBlankSampleAfterResize = sample;
          window.__auditAdapter.instanceCountAfterResize = instances.length;
        }
      } catch (err) {
        console.error('[audit-adapter] resize 重挂载失败', err);
      }
    }, 120);
  });
}

boot().catch(showError);
</script>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// 单款构建与 CLI
// ---------------------------------------------------------------------------

export function resolveGameEntry({ gameId, gamesRoot, entryArg }) {
  const gameDir = path.join(path.resolve(gamesRoot), gameId);
  const lowpoly = readJsonIfExists(path.join(gameDir, 'lowpoly.json')) || {};
  const fromLowpoly = typeof lowpoly.entry === 'string' && lowpoly.entry.trim() ? lowpoly.entry.trim() : null;
  let entry = entryArg || fromLowpoly || 'index.html';
  entry = entry.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!entry || entry.startsWith('/') || entry.includes('://') || entry.split('/').includes('..')) {
    fail(`游戏 ${gameId} 的 entry 非法：${JSON.stringify(entryArg || fromLowpoly || entry)}`);
  }
  const title = (typeof lowpoly.title === 'string' && lowpoly.title.trim()) ? lowpoly.title.trim() : gameId;
  return { gameDir, entry, title, lowpoly };
}

export function buildGameAdapter({ gameId, gamesRoot, engineRoot, outRoot, entryArg, engineCopied }) {
  assertValidGameId(gameId);
  const outRootAbs = path.resolve(outRoot);
  const { gameDir, entry, title } = resolveGameEntry({ gameId, gamesRoot, entryArg });
  if (!fs.existsSync(gameDir) || !fs.statSync(gameDir).isDirectory()) {
    fail(`游戏目录不存在：${gameId}（${toPosix(gameDir)}）`);
  }
  let manifest = null;
  let manifestError = null;
  try {
    manifest = readGameSourceManifest(gameDir);
  } catch (err) {
    manifestError = String(err && err.message ? err.message : err);
  }
  let sceneData;
  if (manifest) {
    sceneData = buildSceneForGame({ gameId, title, gameDir, manifest });
  } else {
    sceneData = buildSceneForGame({ gameId, title, gameDir, manifest: { candidateFiles: [], inlineScripts: [], cssFiles: [], inlineStyles: [] } });
    sceneData.meta.manifestError = manifestError;
    sceneData.meta.note = `游戏源码清单解析失败（${manifestError}），使用基础场景`;
  }
  const scene = {
    schema: SCENE_SCHEMA,
    gameId,
    title,
    entry,
    bundle: sceneData.bundle,
    instances: sceneData.instances,
    meta: sceneData.meta,
  };
  const gameOut = path.join(outRootAbs, gameId);
  fs.mkdirSync(gameOut, { recursive: true });
  const sceneText = `${JSON.stringify(scene, null, 2)}\n`;
  fs.writeFileSync(path.join(gameOut, 'scene.json'), sceneText, 'utf8');
  const html = renderIndexHtml({ gameId, title, entry });
  fs.writeFileSync(path.join(gameOut, 'index.html'), html, 'utf8');
  return {
    game: gameId,
    ok: true,
    out: toPosix(path.relative(process.cwd(), gameOut) || gameOut),
    outAbs: gameOut,
    entry,
    title,
    engineCopied,
    scene,
  };
}

export function parseArgs(argv = []) {
  const opts = {
    game: null,
    games: null,
    gamesRoot: null,
    engineRoot: null,
    outRoot: null,
    entry: null,
    help: false,
  };
  const args = Array.from(argv);
  const readValue = (i, inlineVal, flag) => {
    if (inlineVal !== undefined) return { value: inlineVal, nextIdx: i };
    if (i + 1 >= args.length) fail(`命令行参数 ${flag} 缺少取值`);
    return { value: args[i + 1], nextIdx: i + 1 };
  };
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i];
    if (raw === '--help' || raw === '-h') { opts.help = true; continue; }
    if (!raw.startsWith('--')) fail(`未知命令行参数：${raw}`);
    const eq = raw.indexOf('=');
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inlineVal = eq === -1 ? undefined : raw.slice(eq + 1);
    if (flag === '--game') {
      const r = readValue(i, inlineVal, flag);
      opts.game = assertValidGameId(String(r.value).trim());
      i = r.nextIdx;
    } else if (flag === '--games') {
      const r = readValue(i, inlineVal, flag);
      const list = String(r.value).split(',').map((s) => s.trim()).filter(Boolean);
      if (!list.length) fail('--games 至少需要一个游戏 id');
      opts.games = list.map(assertValidGameId);
      i = r.nextIdx;
    } else if (flag === '--games-root') {
      const r = readValue(i, inlineVal, flag);
      opts.gamesRoot = String(r.value).trim();
      i = r.nextIdx;
    } else if (flag === '--engine-root') {
      const r = readValue(i, inlineVal, flag);
      opts.engineRoot = String(r.value).trim();
      i = r.nextIdx;
    } else if (flag === '--out-root') {
      const r = readValue(i, inlineVal, flag);
      opts.outRoot = String(r.value).trim();
      i = r.nextIdx;
    } else if (flag === '--entry') {
      const r = readValue(i, inlineVal, flag);
      opts.entry = String(r.value).trim();
      i = r.nextIdx;
    } else {
      fail(`不支持的命令行参数：${flag}`);
    }
  }
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write([
      'Audit 浏览器适配版构建器',
      '用法：node tools/browser-adapter/build-game-adapter.mjs --game <id> --games-root <dir> --out-root <dir> [--engine-root <dir>] [--entry <entry.html>]',
      '批量：node tools/browser-adapter/build-game-adapter.mjs --games <id1,id2> --games-root <dir> --out-root <dir>',
      '单款成功输出一行 JSON：{"game":"<id>","ok":true,"out":"<路径>"}；批量时每款一行。',
      '',
    ].join('\n'));
    return 0;
  }
  if (!opts.gamesRoot) fail('缺少必填参数 --games-root');
  if (!opts.outRoot) fail('缺少必填参数 --out-root');
  if (opts.game && opts.games) fail('--game 与 --games 不能同时使用');
  if (!opts.game && !opts.games) fail('缺少必填参数 --game 或 --games');
  const gameIds = opts.games ? opts.games.slice() : [opts.game];
  const engineRoot = opts.engineRoot ? path.resolve(opts.engineRoot) : DEFAULT_ENGINE_ROOT;
  const gamesRoot = path.resolve(opts.gamesRoot);
  const outRoot = path.resolve(opts.outRoot);
  if (!fs.existsSync(engineRoot) || !fs.statSync(engineRoot).isDirectory()) {
    fail(`引擎根目录不存在：${toPosix(engineRoot)}`);
  }
  if (!fs.existsSync(gamesRoot) || !fs.statSync(gamesRoot).isDirectory()) {
    fail(`games 根目录不存在：${toPosix(gamesRoot)}`);
  }
  const engineCopied = copyEngineRuntime(engineRoot, outRoot);
  for (const gameId of gameIds) {
    const result = buildGameAdapter({ gameId, gamesRoot, engineRoot, outRoot, entryArg: opts.entry || undefined, engineCopied });
    process.stdout.write(`${JSON.stringify({ game: result.game, ok: true, out: result.out })}\n`);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Audit 适配构建失败：${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
