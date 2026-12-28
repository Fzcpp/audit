#!/usr/bin/env node
// M264 M1 visual evidence browser capture runner (reference window, NOT a formal gate window).
//
// Real-browser capture for the three arms the M255 adapter (visual-evidence-adapter.mjs)
// consumes, on this machine's Windows Chrome 159 + AMD D3D11 non-exclusive reference window:
//   - box:      official Chrome DOM getBoundingClientRect boxes (DOM mirror of the frozen
//               mountIR preset scene) vs mountIR own-rust frozen vector boxes, paired by
//               stable id `${componentKey}:${nodeId}[:track|:fill|:text]` (never by index).
//               Glyph quads have no DOM counterpart element and are excluded (disclosed).
//   - vsChrome: mountIR own-rust candidate screenshot vs official-Chrome DOM mirror golden
//               screenshot (paint/blob via golden-compare computePaintBlob; ink via
//               computeInkShift over DOM textRects; inkMass via computeInkMass over DOM
//               line bands). goldenProvenance is 'official-chrome' because the golden is
//               rendered by the real Chrome DOM engine in the same browser run.
//               goldenKind is 'dom-mirror': this golden is a runner-authored DOM mirror
//               of the frozen preset scene, rendered by the local Chrome DOM engine in
//               this run (a same-browser synthetic reference), NOT the official golden
//               corpus in docs/06 §2.1/§2.4 (official Chrome on the same game source).
//               vsChrome numbers from this runner are reference-window synthetic
//               evidence only; the formal gate still requires an official golden.
//   - irVsOld:  mountIR own-rust (IR arm) vs mountIR prototype JS pipeline (old arm)
//               settled screenshots (delta>4 / maxDelta via pixel-gates computeIrVsOld).
//               Settled = last 4 rAF frames with 0 bufferSubData uploads and identical
//               (instancesDrawn, drawCallsTotal) signature in both arms.
//
// Browser discipline (docs/10 §3.2, mirrors tools/mountir/run-mountir.mjs): holds exactly
// ONE .team/slots slot (atomic 'wx' create, rename release after pid/task verification),
// NEVER creates or holds .team/chrome.lock, launches ONE Chrome instance for the whole run,
// verifies no residual chrome.exe processes after close. Output defaults to gitignored
// audit/out/m264-visual-evidence/ and refuses committed reports/ unless explicitly allowed.
//
// Fail-closed: any arm that cannot be honestly captured (missing golden page, unsettled
// frames, non-formal environment, dimension mismatch, page boot error) is recorded as a
// blocker and omitted from the assembled adapter input — never fabricated, never zero-filled.
// Exit code: 0 only when all three arms captured for DPR=1+2 AND normalizeVisualEvidence
// accepts the assembled input; 1 otherwise (metrics that merely exceed a hard gate are
// still emitted verbatim by the adapter with pass=false and do not by themselves exit 1
// unless the adapter rejects the input shape).

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  normalizeVisualEvidence,
  M1_BOX_SOURCE,
  M1_GOLDEN_PROVENANCE,
  M1_IRVSOLD_ARM,
} from './visual-evidence-adapter.mjs';
import {
  validateM1FormalEnvManifest,
  parseChromeMajor,
  assertSameFormalEnv,
} from './formal-env-manifest.mjs';
import {
  computePaintBlob,
  computeInkShift,
  computeInkMass,
} from '../golden-compare/compare-metrics.mjs';
import { computeIrVsOld } from '../pixel-gates/metrics.mjs';
import {
  PROTOTYPE_VIEWPORT,
  DECK_VIEWPORT,
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';
import { computeTextSlotGeometry } from '../../prototypes/mountir/draw-plan.mjs';
import {
  ATLAS_BASELINE_OFFSET,
  ATLAS_FONT_SIZE,
  collectTextFontSizes,
  createFallbackGlyphMetrics,
  glyphSlotIndex,
  resolveNativeGlyphPlan,
} from '../../prototypes/mountir/text-atlas.mjs';
import { resolveOwnRustAssets } from '../mountir/own-rust-assets.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(__dirname, '..', '..');
const DEFAULT_OUT_DIR = path.join(AUDIT_DIR, 'out', 'm264-visual-evidence');
const FONT_ROUTE = '/__mountir-font';
const VIEWPORT = Object.freeze({ width: PROTOTYPE_VIEWPORT.width, height: PROTOTYPE_VIEWPORT.height });
const FONT_FAMILIES = Object.freeze(['Consolas', 'Courier New', 'Arial', 'Segoe UI']);
const SETTLE_REQUIRED_STABLE_FRAMES = 4;
const SETTLE_COLLECT_FRAMES = 12;
const BOX_TOLERANCE_PX = 0.5;
// M297: shared atlas metrics for DOM-mirror slot geometry. Only fontSize/cell
// scalars feed computeTextSlotGeometry; advances are never read here.
const FALLBACK_GLYPH_METRICS = Object.freeze(createFallbackGlyphMetrics());
// M315: geometry.designBaseline (fractional CSS layout baseline) is the
// authoritative calibration target for the mirror (keeps measured textRect /
// baselineCss stable); geometry.baselineY is the integer CSS px baseline Chrome
// rasterizes at round(designBaseline) and the engine snaps to. ATLAS_BASELINE_OFFSET
// stays as the legacy startY+offset fallback when a caller passes no designBaseline.
export const DOM_MIRROR_TEXT_GOLDEN_SOURCE = 'runner-authored DOM mirror of the frozen preset scene with M297 preset-slot text geometry (per-character absolute spans via computeTextSlotGeometry, Consolas bold atlas font; M318 resolves the same per-(fontSize,dpr) native atlas page geometry the engine uses on even DPRs, preserving design glyph centers and baselines), rendered by the local Chrome DOM engine in this run (same-browser synthetic reference); NOT the official golden corpus of docs/06 §2.1/§2.4 — the formal gate still requires an official golden on the same game source';

// M318: DOM-mirror geometry metrics for one DPR. Even DPRs resolve the same
// native-page plan draw-plan uses (design centers/baselines preserved; native
// quad width/height are (cellW-1)/dpr x (cellH-1)/dpr); odd DPRs stay legacy.
export function domMirrorGlyphMetricsForDpr(bundle, dpr) {
  const plan = resolveNativeGlyphPlan({ fontSizes: [...collectTextFontSizes(bundle)], dpr });
  return plan.ok ? { ...FALLBACK_GLYPH_METRICS, nativePlan: plan } : FALLBACK_GLYPH_METRICS;
}

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.ttf': 'font/ttf',
  '.ttc': 'font/collection',
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function finite(v, label) {
  if (!isFiniteNumber(v)) throw new TypeError(`${label} must be a finite number, got ${String(v)}`);
  return v;
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

// --------------------------------------------------------------- CLI args / out dir

function requireValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value`);
  return value;
}

function requirePositiveInt(argv, index, flag) {
  const raw = requireValue(argv, index, flag);
  if (!/^\d+$/.test(raw) || Number.parseInt(raw, 10) <= 0) {
    throw new Error(`${flag} requires a positive integer, got: ${raw}`);
  }
  return Number.parseInt(raw, 10);
}

export function parseCaptureArgs(argv) {
  const args = {
    outDir: DEFAULT_OUT_DIR,
    chromePath: process.env.CHROME || '',
    fontPath: '',
    lockPollMs: 5000,
    lockMaxWaitMs: 15 * 60 * 1000,
    allowReportsWrite: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    if (t === '--out-dir') { args.outDir = path.resolve(requireValue(argv, i, '--out-dir')); i += 1; }
    else if (t === '--chrome') { args.chromePath = requireValue(argv, i, '--chrome'); i += 1; }
    else if (t === '--font') { args.fontPath = requireValue(argv, i, '--font'); i += 1; }
    else if (t === '--lock-poll-ms') { args.lockPollMs = requirePositiveInt(argv, i, '--lock-poll-ms'); i += 1; }
    else if (t === '--lock-max-wait-ms') {
      const raw = requireValue(argv, i, '--lock-max-wait-ms');
      if (!/^\d+$/.test(raw)) throw new Error(`--lock-max-wait-ms requires a non-negative integer, got: ${raw}`);
      args.lockMaxWaitMs = Number.parseInt(raw, 10);
      i += 1;
    }
    else if (t === '--allow-reports-write') args.allowReportsWrite = true;
    else if (t === '--help' || t === '-h') args.help = true;
    else throw new Error(`unknown argument ${t}`);
  }
  return args;
}

function realpathForGuard(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    let current = p;
    const tail = [];
    for (;;) {
      try {
        return path.join(fs.realpathSync(current), ...tail);
      } catch {
        const parent = path.dirname(current);
        if (parent === current) return path.resolve(p);
        tail.unshift(path.basename(current));
        current = parent;
      }
    }
  }
}

// Refuse writing into committed reports/ by default (same policy as run-mountir.mjs).
export function resolveCaptureOutDir(outDir, { allowReportsWrite = false } = {}) {
  const resolved = path.resolve(outDir);
  const reportsDir = path.resolve(AUDIT_DIR, 'reports');
  const realReports = realpathForGuard(reportsDir);
  const realOut = realpathForGuard(resolved);
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rel = path.relative(fold(realReports), fold(realOut));
  const inside = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  if (inside && !allowReportsWrite) {
    throw new Error(`refusing --out-dir inside committed reports/ directory by default: ${outDir} (pass --allow-reports-write)`);
  }
  return resolved;
}

// --------------------------------------------------------------- frozen scenario

// One frozen scene shared by all three arms: mountIR full preset bundle, deck cards
// repositioned exactly like runColdMountScenario (22 + col*122, DECK_VIEWPORT.y+8+row*136,
// cold progress formula), plus the same 10 slot updates run-mountir applies post-mount.
export function buildFrozenScenario() {
  const bundle = createFullSceneBundle();
  const shellInst = buildDeckShellInstances();
  const cardInst = buildDeckCardInstances({ count: 22, selectedIndex: 2 });
  cardInst.forEach((c, i) => {
    const col = i % 3;
    const row = Math.floor(i / 3);
    c.x = 22 + col * 122;
    c.y = DECK_VIEWPORT.y + 8 + row * 136;
    c.slots = { level: String(10 + (i % 5)), progress: Math.round((0.4 + ((i * 7) % 55) / 100) * 100) / 100, selected: i === 2 };
  });
  const hudInst = buildHudInstances({ handCount: 5 });
  const instances = [...shellInst, ...cardInst, ...hudInst];
  const updates = [
    ['card-2', 'progress', 0.92],
    ['card-2', 'selected', false],
    ['card-0', 'selected', true],
    ['card-2', 'level', '14'],
    ['hud', 'timer', '1:45'],
    ['hud', 'elixirValue', '8'],
    ['hud', 'leftCrowns', '2'],
    ['hud', 'rightCrowns', '1'],
    ['hud', 'elixirProgress', 0.75],
    ['hand-0', 'selected', true],
  ].map(([key, slot, value]) => ({ key, slot, value }));
  return { bundle, instances, updates };
}

function rawNodeSlots(node) {
  const out = [];
  if (node.slot) out.push(node.slot);
  if (Array.isArray(node.slots)) out.push(...node.slots);
  return out;
}

// Effective logical slot values per instance key: slot initial <- instance slots <- updates.
export function effectiveSlotValues(bundle, instances, updates) {
  const templateByName = new Map(bundle.templates.map((t) => [t.name, t]));
  const byKey = {};
  for (const inst of instances) {
    const tpl = templateByName.get(inst.template);
    if (!tpl) throw new Error(`effectiveSlotValues: unknown template ${inst.template} for instance ${inst.key}`);
    const values = {};
    for (const node of tpl.nodes) {
      for (const sd of rawNodeSlots(node)) {
        if (sd.initial !== undefined) values[sd.name] = sd.initial;
      }
    }
    if (inst.slots) Object.assign(values, inst.slots);
    byKey[inst.key] = values;
  }
  for (const u of updates) {
    if (!byKey[u.key]) throw new Error(`effectiveSlotValues: update targets unknown instance ${u.key}`);
    byKey[u.key][u.slot] = u.value;
  }
  return byKey;
}

// Mirrors draw-plan.mjs computeProgressBox: fill rect = [x, y, x + w*fround(p), y + h].
export function computeProgressFillRect(box, value) {
  const [x, y, w, h] = box.map((v, i) => finite(v, `progress box[${i}]`));
  const p = Math.fround(finite(value, 'progress value'));
  return [x, y, x + w * p, y + h];
}

export function cssColor(color, label) {
  if (!Array.isArray(color) || color.length !== 4) throw new TypeError(`${label} must be [r,g,b,a]`);
  const [r, g, b, a] = color.map((c, i) => finite(c, `${label}[${i}]`));
  const to255 = (v) => Math.max(0, Math.min(255, Math.round(v * 255)));
  return `rgba(${to255(r)},${to255(g)},${to255(b)},${Math.max(0, Math.min(1, a))})`;
}

function escapeHtmlText(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function px(v, label) {
  return `${finite(v, label)}px`;
}

// Official-Chrome DOM mirror of the frozen scene. Same preset boxes/colors/fonts the
// mountIR arms mount; rendered by the real Chrome DOM engine (the vsChrome golden and
// box reference). Element outer boxes equal preset node boxes (border-box), placed at
// instance x/y. Progress fill width = w * effective progress (exact float px).
//
// M312: progress fill carries the progress node's preset radii as its own
// border-radius inside the overflow:hidden rounded track — draw-plan writes the
// fill instance with node.radii on all four corners, so a square-ended child
// rect did not mirror the preset (it changed the trailing edge into a straight
// cut and, at fractional widths, Chrome's CSS-pixel rounding moved it too).
//
// M297: DOM-mirror text now follows preset slot geometry. Each text node is
// emitted as one absolutely-positioned span per character slot, positioned with
// computeTextSlotGeometry (quadW/quadH/stepX/baseX/startY from the shared atlas
// metrics) instead of CSS-flex centering of the whole
// string. mountIR centers the whole maxChars slot segment and anchors each
// glyph at baseX + i*stepX, skipping code points outside the 0x20..0x7e atlas;
// flex centering by actual string length shifted e.g. a single crown digit by
// ~1 step (~11px) relative to the candidate. The DOM mirror keeps the same
// Consolas bold font family the glyph atlas bakes with (ATLAS_FONT).
// Vertical placement is calibrated in-page (see captureDomMirrorArm): spans
// are nudged so their measured alphabetic baseline lands on the design layout
// baseline (data-slot-design-baseline, the M297 target; M315 keeps this so the
// measured textRect/baselineCss stay unchanged). Chrome DOM rasterizes that
// baseline on whole CSS px at round(designBaseline), and mountIR snaps its glyph
// quad baseline to the same integer (data-slot-baseline-y, computeGlyphQuadSnap
// in draw-plan.mjs). M318: on even integer DPRs the mirror resolves the same
// native atlas page plan as the engine (quadW/quadH = (cell-1)/dpr, design
// glyph centers and baselines preserved; see domMirrorGlyphMetricsForDpr).
// Legacy markup without data-slot-design-baseline falls back to the M297
// startY + atlas-offset target.
// M297 R1: text boxes collected under overflow:hidden ancestors (the cardTile
// scissor wrapper and #stage) are clipped against every clipping ancestor's
// rect in computeVsChromeMetrics; boxes with no visible intersection are
// skipped and disclosed via clippedTextBoxes. getBoundingClientRect ignores
// ancestor clipping, so without this the below-the-deck card levelTexts
// (y>=612) pollute ink/inkMass with empty-rect artifacts and mask the
// capacity pill / elixir bar in paint/blob.
export function buildDomMirrorHtml({ bundle, instances, slotValuesByKey, viewport = VIEWPORT, dpr = 1, glyphMetrics = null }) {
  const mirrorMetrics = glyphMetrics || domMirrorGlyphMetricsForDpr(bundle, dpr);
  const templateByName = new Map(bundle.templates.map((t) => [t.name, t]));
  const elementsForInstance = (inst) => {
    const tpl = templateByName.get(inst.template);
    if (!tpl) throw new Error(`buildDomMirrorHtml: unknown template ${inst.template} for instance ${inst.key}`);
    const values = slotValuesByKey[inst.key] || {};
    const ox = finite(inst.x || 0, `${inst.key}.x`);
    const oy = finite(inst.y || 0, `${inst.key}.y`);
    const offX = finite(inst.offsetX || 0, `${inst.key}.offsetX`);
    const offY = finite(inst.offsetY || 0, `${inst.key}.offsetY`);
    const tx = ox + offX;
    const ty = oy + offY;
    const els = [];
    for (const node of tpl.nodes) {
      const [bx, by, bw, bh] = node.box;
      const left = tx + finite(bx, `${node.id}.box[0]`);
      const top = ty + finite(by, `${node.id}.box[1]`);
      const width = finite(bw, `${node.id}.box[2]`);
      const height = finite(bh, `${node.id}.box[3]`);
      const radii = typeof node.radii === 'number' ? node.radii : 0;
      const radiusCss = radii > 0 ? `border-radius:${px(radii, `${node.id}.radii`)};` : '';
      const slots = rawNodeSlots(node);
      const visSlot = slots.find((s) => s.type === 'visibility');
      let opacity = node.opacity !== undefined ? finite(node.opacity, `${node.id}.opacity`) : 1;
      if (visSlot) opacity = values[visSlot.name] ? (node.visibleOpacity !== undefined ? finite(node.visibleOpacity, `${node.id}.visibleOpacity`) : 1) : 0;
      const opacityCss = opacity !== 1 ? `opacity:${opacity};` : '';
      const base = `position:absolute;left:${px(left, `${node.id}.left`)};top:${px(top, `${node.id}.top`)};width:${px(width, `${node.id}.width`)};height:${px(height, `${node.id}.height`)};${radiusCss}${opacityCss}`;
      if (node.kind === 'progress') {
        const progSlot = slots.find((s) => s.type === 'progress');
        const p = progSlot && values[progSlot.name] !== undefined
          ? finite(values[progSlot.name], `${node.id} progress value`)
          : finite(node.progress !== undefined ? node.progress : 1, `${node.id}.progress`);
        const fillW = computeProgressFillRect([left, top, width, height], p)[2] - left;
        const fillRadiusCss = radii > 0 ? `border-radius:${px(radii, `${node.id}.radii`)};` : '';
        els.push(
          `<div data-box-id="${inst.key}:${node.id}:track" data-box-kind="track" style="${base}background:${cssColor(node.trackColor, `${node.id}.trackColor`)};overflow:hidden;">`
          + `<div data-box-id="${inst.key}:${node.id}:fill" data-box-kind="fill" style="position:absolute;left:0px;top:0px;width:${px(fillW, `${node.id}.fillWidth`)};height:100%;${fillRadiusCss}background:${cssColor(node.fillColor, `${node.id}.fillColor`)};"></div></div>`,
        );
      } else if (node.kind === 'text') {
        const textSlot = slots.find((s) => s.type === 'text');
        const text = textSlot && values[textSlot.name] !== undefined ? String(values[textSlot.name]) : String(node.text || '');
        const fontSize = finite(node.fontSize !== undefined ? node.fontSize : 20, `${node.id}.fontSize`);
        // M297: per-slot spans at mountIR slot geometry (see header). Glyph
        // codes outside the atlas range are skipped exactly like
        // computeTextQuadsLocal, so slot indices stay aligned.
        const geometry = computeTextSlotGeometry(
          { ...node, fontSize },
          mirrorMetrics,
          [left, top, width, height],
        );
        const colorCss = cssColor(node.textColor || [1, 1, 1, 1], `${node.id}.textColor`);
        const glyphEls = [];
        let slotIndex = 0;
        for (let ci = 0; ci < text.length && slotIndex < geometry.maxChars; ci += 1) {
          if (glyphSlotIndex(text.charCodeAt(ci)) < 0) continue;
          const gx = geometry.xs[slotIndex];
          glyphEls.push(
            `<span data-glyph-slot="${slotIndex}" style="position:absolute;left:${px(gx - left, `${node.id}.glyphLeft`)};top:${px(geometry.startY - top, `${node.id}.glyphTop`)};width:${px(geometry.quadW, `${node.id}.quadW`)};height:${px(geometry.quadH, `${node.id}.quadH`)};display:flex;align-items:center;justify-content:center;font-family:Consolas,'Courier New',monospace;font-weight:bold;font-size:${px(fontSize, `${node.id}.fontSize`)};line-height:1;color:${colorCss};">${escapeHtmlText(text[ci])}</span>`,
          );
          slotIndex += 1;
        }
        els.push(
          `<div data-box-id="${inst.key}:${node.id}:text" data-box-kind="text" data-font-size-css="${fontSize}" data-slot-base-x="${geometry.baseX}" data-slot-start-y="${geometry.startY}" data-slot-design-baseline="${geometry.designBaseline}" data-slot-baseline-y="${geometry.baselineY}" data-slot-quad-w="${geometry.quadW}" data-slot-quad-h="${geometry.quadH}" data-slot-step-x="${geometry.stepX}" data-slot-max-chars="${geometry.maxChars}" style="${base}color:${colorCss};overflow:visible;">${glyphEls.join('')}</div>`,
        );
      } else if (node.kind === 'ring') {
        // Outer rect holds the preset box exactly (this is the measured element).
        // The visible ring is an inset box-shadow on a local layer covering the
        // outer rect: mountIR ring = outer rounded rect minus a hole inset by
        // `insets` on every side, which is exactly an inset shadow of thickness
        // `insets`. A CSS border would be clamped by border-box when
        // insets*2 > box size (e.g. the 4px shellBorder), and a bordered inner
        // element inset by `insets` would sit under later fill siblings.
        const inset = finite(node.insets || 0, `${node.id}.insets`);
        const innerRadius = radii > 0 ? `border-radius:${px(radii, `${node.id}.radii`)};` : '';
        els.push(`<div data-box-id="${inst.key}:${node.id}" data-box-kind="vector" style="${base}"><div style="position:absolute;left:0px;top:0px;right:0px;bottom:0px;${innerRadius}box-shadow:inset 0 0 0 ${px(inset, `${node.id}.ringWidth`)} ${cssColor(node.color, `${node.id}.color`)};"></div></div>`);
      } else if (node.kind === 'gradient') {
        const g = node.gradient;
        const stops = g.stops.map((s) => `${cssColor(s.color, `${node.id}.stop.color`)} ${finite(s.pos, `${node.id}.stop.pos`) * 100}%`).join(',');
        const angle = finite(g.angleDeg !== undefined ? g.angleDeg : 180, `${node.id}.gradient.angleDeg`);
        els.push(`<div data-box-id="${inst.key}:${node.id}" data-box-kind="vector" style="${base}background:linear-gradient(${angle}deg,${stops});"></div>`);
      } else {
        els.push(`<div data-box-id="${inst.key}:${node.id}" data-box-kind="vector" style="${base}background:${cssColor(node.color, `${node.id}.color`)};"></div>`);
      }
    }
    let html = els.join('');
    if (Array.isArray(tpl.scissorRect)) {
      const [sx, sy, sw, sh] = tpl.scissorRect;
      html = `<div style="position:absolute;left:${px(sx, 'scissor.x')};top:${px(sy, 'scissor.y')};width:${px(sw, 'scissor.w')};height:${px(sh, 'scissor.h')};overflow:hidden;"><div style="position:absolute;left:${px(-sx, 'scissor.innerX')};top:${px(-sy, 'scissor.innerY')};width:${px(viewport.width, 'scissor.innerW')};height:${px(viewport.height, 'scissor.innerH')};">${html}</div></div>`;
    }
    return html;
  };
  const body = instances.map(elementsForInstance).join('');
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + `<style>*{margin:0;padding:0;box-sizing:border-box;}html,body{width:${viewport.width}px;height:${viewport.height}px;overflow:hidden;background:#0d1526;}#stage{position:relative;width:${viewport.width}px;height:${viewport.height}px;overflow:hidden;background:#0d1526;}</style>`
    + `</head><body><div id="stage">${body}</div></body></html>`;
}


// --------------------------------------------------------------- box pairing

// ------------------------------------------------------ clipping / calibration

// Rect intersection in CSS px, [x, y, width, height] form. Returns the visible
// overlap or null when there is none (touching edges count as no area).
export function intersectRects(a, b) {
  if (!Array.isArray(a) || a.length !== 4 || !Array.isArray(b) || b.length !== 4) return null;
  if (!a.every(isFiniteNumber) || !b.every(isFiniteNumber)) return null;
  const x0 = Math.max(a[0], b[0]);
  const y0 = Math.max(a[1], b[1]);
  const x1 = Math.min(a[0] + a[2], b[0] + b[2]);
  const y1 = Math.min(a[1] + a[3], b[1] + b[3]);
  if (!(x1 > x0 && y1 > y0)) return null;
  return [x0, y0, x1 - x0, y1 - y0];
}

// Visible part of a textRect after intersecting every ancestor clipping rect
// (CSS px, [x, y, w, h]). Returns null when the text is fully clipped away.
export function clipVisibleRect(textRect, clipRects) {
  if (!Array.isArray(textRect) || textRect.length !== 4 || !textRect.every(isFiniteNumber)) return null;
  if (!(textRect[2] > 0 && textRect[3] > 0)) return null;
  let visible = [...textRect];
  if (Array.isArray(clipRects)) {
    for (const clip of clipRects) {
      visible = intersectRects(visible, clip);
      if (!visible) return null;
    }
  }
  return visible;
}

// DOM-mirror vertical calibration offset in stage space (R1 P2-3): target and
// current baselines are both stage-relative, so the correction is independent
// of the stage's viewport offset. spanTopCss is the span range top relative
// to the stage; fontAscentCss is the canvas fontBoundingBoxAscent.
// M315: when geometry.designBaseline (fractional CSS layout baseline, the same
// model the M297 mirror always used) is supplied it is the target directly; the
// mirror keeps the Chrome layout baseline while Chrome's rasterizer snaps the
// painted glyph baseline to round(designBaseline) and mountIR snaps its quad
// baseline to the same integer. startY/atlasBaselineOffset/scale stay as the
// legacy fallback.
export function computeVerticalCorrectionPx({ designBaseline, startY, atlasBaselineOffset, scale, spanTopCss, fontAscentCss }) {
  const targetBaseline = designBaseline !== undefined && designBaseline !== null
    ? finite(designBaseline, 'designBaseline')
    : finite(startY, 'startY') + finite(atlasBaselineOffset, 'atlasBaselineOffset') * finite(scale, 'scale');
  const currentBaseline = finite(spanTopCss, 'spanTopCss') + finite(fontAscentCss, 'fontAscentCss');
  return Math.round((targetBaseline - currentBaseline) * 100) / 100;
}

function normalizeRect(rect) {
  if (!Array.isArray(rect) || rect.length !== 4) return null;
  const [x0, y0, x1, y1] = rect.map((v) => (isFiniteNumber(v) ? v : NaN));
  if (![x0, y0, x1, y1].every(Number.isFinite)) return null;
  return { x0, y0, x1, y1 };
}

function rectToXywh(r) {
  return { x: r.x0, y: r.y0, width: r.x1 - r.x0, height: r.y1 - r.y0 };
}

// Pair mountIR vector boxes (getLogicalBoxes order-independent) with Chrome DOM
// reference boxes strictly by stable id. Glyph boxes (glyphIndex !== null) have no
// DOM counterpart and are excluded with disclosure (counted in glyphExcluded).
// DOM text boxes are likewise excluded from the vector box pairing: mountIR text
// geometry is per-glyph quads (already glyphExcluded stream), while the DOM text
// element box is the typographic container. Text content is cross-checked
// separately by compareTextContents (DOM text vs mountIR text slot values) and
// text pixels are gated by the vsChrome ink/inkMass arms.
// Duplicate ids on either side fail closed (return an error, never zip).
export function pairBoxesById(referenceBoxes, adaptedBoxes, { tolerancePx = BOX_TOLERANCE_PX, textBoxesExcluded = [] } = {}) {
  if (!Array.isArray(referenceBoxes) || !Array.isArray(adaptedBoxes)) {
    throw new TypeError('pairBoxesById: referenceBoxes and adaptedBoxes must be arrays');
  }
  if (!isFiniteNumber(tolerancePx) || tolerancePx < 0 || tolerancePx > BOX_TOLERANCE_PX) {
    throw new RangeError(`pairBoxesById: tolerancePx must be within [0, ${BOX_TOLERANCE_PX}] (never loosen the 0.5px gate), got ${String(tolerancePx)}`);
  }
  const errors = [];
  const refMap = new Map();
  const excludedTextIds = new Set(Array.isArray(textBoxesExcluded) ? textBoxesExcluded : []);
  let textReferenceExcluded = 0;
  for (const b of referenceBoxes) {
    if (!b || typeof b.id !== 'string' || !b.id) { errors.push('reference box missing stable id'); continue; }
    if (excludedTextIds.has(b.id)) { textReferenceExcluded += 1; continue; }
    if (refMap.has(b.id)) errors.push(`reference duplicate id: ${b.id}`);
    const r = normalizeRect(b.rect);
    if (!r) { errors.push(`reference box ${b.id} has malformed rect`); continue; }
    refMap.set(b.id, b);
  }
  const adaptedMap = new Map();
  let glyphExcluded = 0;
  for (const b of adaptedBoxes) {
    if (!b || typeof b.id !== 'string' || !b.id) { errors.push('adapted box missing stable id'); continue; }
    if (b.glyphIndex !== null && b.glyphIndex !== undefined) { glyphExcluded += 1; continue; }
    if (adaptedMap.has(b.id)) errors.push(`adapted duplicate id: ${b.id}`);
    const r = normalizeRect(b.rect);
    if (!r) { errors.push(`adapted box ${b.id} has malformed rect`); continue; }
    adaptedMap.set(b.id, b);
  }
  let maxBoxDelta = 0;
  let rectDiffCount = 0;
  let compared = 0;
  const onlyReference = [];
  const onlyAdapted = [];
  const worst = [];
  for (const [id, ref] of refMap) {
    const cand = adaptedMap.get(id);
    if (!cand) { onlyReference.push(id); continue; }
    const rv = rectToXywh(normalizeRect(ref.rect));
    const cv = rectToXywh(normalizeRect(cand.rect));
    const deltas = [
      Math.abs(rv.x - cv.x),
      Math.abs(rv.y - cv.y),
      Math.abs(rv.width - cv.width),
      Math.abs(rv.height - cv.height),
    ];
    const localMax = Math.max(...deltas);
    compared += 1;
    if (localMax > maxBoxDelta) maxBoxDelta = localMax;
    if (localMax > tolerancePx) {
      rectDiffCount += 1;
      worst.push({ id, maxDelta: localMax, deltas, reference: rv, adapted: cv });
    }
  }
  for (const id of adaptedMap.keys()) {
    if (!refMap.has(id)) onlyAdapted.push(id);
  }
  onlyReference.sort();
  onlyAdapted.sort();
  worst.sort((a, b) => b.maxDelta - a.maxDelta);
  // Text content is NOT compared here: real mountIR text boxes are glyph quads
  // excluded above, so there is no kind:'text' adapted box to pair with. Use
  // compareTextContents(domTextBoxes, slotsByKey, bundle) for the true check.
  const textMismatches = 0;
  return {
    compared,
    referenceCount: refMap.size,
    adaptedCount: adaptedMap.size,
    glyphExcluded,
    textReferenceExcluded,
    maxBoxDelta,
    rectDiffCount,
    onlyReference: onlyReference.length,
    onlyAdapted: onlyAdapted.length,
    onlyReferenceIds: onlyReference,
    onlyAdaptedIds: onlyAdapted,
    textMismatches,
    tolerancePx,
    errors,
    worst: worst.slice(0, 20),
    pass: errors.length === 0 && compared > 0 && maxBoxDelta <= tolerancePx
      && rectDiffCount === 0 && onlyReference.length === 0 && onlyAdapted.length === 0 && textMismatches === 0,
  };
}

// Annotate raw getLogicalBoxes() output with stable ids by replaying the pool-slot
// expansion order documented in draw-plan.mjs mount(): per component, per node in
// template order: progress -> [track, fill]; text -> maxChars glyph slots (glyphIndex
// set, excluded by pairBoxesById); other kinds -> single vector slot. Sequence within
// a component strictly follows poolSlots order, which getLogicalBoxes iterates.
export function annotateMountirBoxes(rawBoxes, bundle, { slotValuesByKey } = {}) {
  if (!Array.isArray(rawBoxes)) throw new TypeError('annotateMountirBoxes: rawBoxes must be an array');
  const templateByName = new Map(bundle.templates.map((t) => [t.name, t]));
  const nodeOrderByTemplate = new Map();
  for (const tpl of bundle.templates) {
    const order = [];
    for (const node of tpl.nodes) {
      if (node.kind === 'progress') order.push({ id: node.id, parts: ['track', 'fill'], kind: 'vector' });
      else if (node.kind === 'text') {
        const maxChars = node.maxChars !== undefined ? node.maxChars : Math.max(1, (node.text ? String(node.text) : '').length);
        order.push({ id: node.id, parts: Array.from({ length: maxChars }, (_, i) => `glyph${i}`), kind: 'text' });
      } else order.push({ id: node.id, parts: ['vector'], kind: node.kind });
    }
    nodeOrderByTemplate.set(tpl.name, order);
  }
  const byComponent = new Map();
  for (const b of rawBoxes) {
    if (!b || typeof b.componentKey !== 'string' || !b.templateName) throw new TypeError('annotateMountirBoxes: raw box missing componentKey/templateName');
    if (!byComponent.has(b.componentKey)) byComponent.set(b.componentKey, []);
    byComponent.get(b.componentKey).push(b);
  }
  const out = [];
  for (const [componentKey, boxes] of byComponent) {
    const ordered = boxes.slice().sort((a, b) => (a.poolSlot ?? 0) - (b.poolSlot ?? 0));
    const tplName = ordered[0].templateName;
    const order = nodeOrderByTemplate.get(tplName);
    if (!order) throw new Error(`annotateMountirBoxes: unknown template ${tplName} for component ${componentKey}`);
    const expectedCount = order.reduce((n, e) => n + e.parts.length, 0);
    if (ordered.length !== expectedCount) {
      throw new Error(`annotateMountirBoxes: component ${componentKey} (${tplName}) pool slot count ${ordered.length} != template expansion ${expectedCount}; refusing to guess ids`);
    }
    let idx = 0;
    for (const entry of order) {
      for (const part of entry.parts) {
        const b = ordered[idx];
        idx += 1;
        const isGlyph = part.startsWith('glyph');
        const id = isGlyph ? `${componentKey}:${entry.id}:${part}` : `${componentKey}:${entry.id}${part === 'vector' ? '' : `:${part}`}`;
        const annotated = { ...b, id, kind: isGlyph ? 'glyph' : entry.kind };
        if (entry.kind === 'text' && isGlyph) {
          // Preserve glyphIndex so pairBoxesById excludes glyph quads honestly.
          annotated.glyphIndex = typeof b.glyphIndex === 'number' ? b.glyphIndex : -1;
        }
        out.push(annotated);
      }
    }
  }
  return out;
}

// Real text-content cross-check: DOM text (textBoxes[].text, authoritative
// rendered string) vs mountIR logical text slot values (getLogicalSlotValues
// textValues) mapped by node -> slot name from the preset templates. Every
// DOM text box must resolve to a slot and match exactly; unresolved slots
// count as mismatches (fail-closed), never skipped.
export function compareTextContents(domTextBoxes, slotsByKey, bundle) {
  if (!Array.isArray(domTextBoxes)) throw new TypeError('compareTextContents: domTextBoxes must be an array');
  if (!slotsByKey || typeof slotsByKey !== 'object') {
    throw new TypeError('compareTextContents: slotsByKey (mountIR getLogicalSlotValues) required');
  }
  const slotNameByNode = new Map();
  for (const tpl of bundle.templates) {
    for (const node of tpl.nodes) {
      if (node.kind !== 'text') continue;
      const textSlot = rawNodeSlots(node).find((s) => s.type === 'text');
      if (!textSlot) throw new Error(`compareTextContents: text node ${tpl.name}:${node.id} has no text slot`);
      slotNameByNode.set(node.id, textSlot.name);
    }
  }
  let compared = 0;
  let textMismatches = 0;
  const mismatches = [];
  for (const tb of domTextBoxes) {
    compared += 1;
    const id = tb && typeof tb.id === 'string' ? tb.id : '';
    const parts = id.split(':');
    const componentKey = parts[0];
    const nodeId = parts.length >= 2 ? parts[1] : '';
    const slotName = slotNameByNode.get(nodeId);
    const values = componentKey ? slotsByKey[componentKey] : undefined;
    const slotValue = slotName && values ? values[slotName] : undefined;
    const domText = tb && tb.text !== undefined && tb.text !== null ? String(tb.text) : '';
    if (slotValue === undefined || slotValue === null || String(slotValue) !== domText) {
      textMismatches += 1;
      mismatches.push({ id, slotName: slotName ?? null, domText, slotValue: slotValue === undefined ? null : String(slotValue) });
    }
  }
  return { compared, textMismatches, mismatches, pass: textMismatches === 0 && compared > 0 };
}

// --------------------------------------------------------------- settle protocol

// Cross-arm settle signature equality (docs/06 §2.1: items/texts counts must
// match between the two arms). Returns null when equal, else a fail reason.
export function crossArmSignatureMismatch(settleA, settleB) {
  const a = settleA && settleA.lastFrame;
  const b = settleB && settleB.lastFrame;
  if (!a || !b) return 'settle signature missing on one arm';
  if (a.instancesDrawn !== b.instancesDrawn || a.drawCallsTotal !== b.drawCallsTotal) {
    return `cross-arm signature mismatch (IR ${a.instancesDrawn}/${a.drawCallsTotal} vs old ${b.instancesDrawn}/${b.drawCallsTotal})`;
  }
  return null;
}

// Settled = last `requiredStableFrames` consecutive rAF frames with 0 uploads and
// identical (instancesDrawn, drawCallsTotal) signature. Returns fail-closed verdict.
export function evaluateSettled(frames, { requiredStableFrames = SETTLE_REQUIRED_STABLE_FRAMES } = {}) {
  if (!Array.isArray(frames) || frames.length < requiredStableFrames) {
    return { settled: false, reason: `only ${Array.isArray(frames) ? frames.length : 0} frames (need >= ${requiredStableFrames} stable)`, stableStreakAtEnd: 0 };
  }
  let streak = 0;
  let prevSig = null;
  for (const f of frames) {
    const sig = `${f.instancesDrawn}|${f.drawCallsTotal}`;
    if (prevSig === null) {
      // First collected frame has no predecessor: it counts as streak 0 and only
      // frames whose signature was observed unchanged from a predecessor count.
      streak = 0;
    } else if (f.bufferSubDataCalls === 0 && sig === prevSig) streak += 1;
    else streak = f.bufferSubDataCalls === 0 ? 1 : 0;
    prevSig = sig;
  }
  const last = frames[frames.length - 1];
  const settled = streak >= requiredStableFrames;
  return {
    settled,
    reason: settled ? 'stable' : `stableStreak=${streak} < required ${requiredStableFrames} (uploads must reach 0 with constant signature)`,
    stableStreakAtEnd: streak,
    lastFrame: { instancesDrawn: last.instancesDrawn, drawCallsTotal: last.drawCallsTotal, bufferSubDataCalls: last.bufferSubDataCalls },
  };
}

// --------------------------------------------------------------- pixel metrics

function pngLike(PNG, filePath) {
  const png = PNG.sync.read(fs.readFileSync(filePath));
  return { width: png.width, height: png.height, data: png.data };
}

// vsChrome metrics for one DPR: golden = official Chrome DOM mirror screenshot,
// candidate = mountIR own-rust screenshot. paint/blob from computePaintBlob
// (textRects MAKE paint/blob blind to text, official behavior, disclosed via
// textMaskedCount); ink from computeInkShift over DOM textRects (device px);
// inkMass from computeInkMass over DOM line bands (golden nodes shaped like
// render-golden golden/<case>.json: { path, style:{fontSize,opacity}, lines:[{x,baseline,width,text}] }).
// textRectsCount / evaluatedInkMassBands are the adapter's anti-fake guards.
export function computeVsChromeMetrics({ PNG, pixelmatch, candidatePath, goldenPath, domEvidence, dpr }) {
  if (!domEvidence || !Array.isArray(domEvidence.textBoxes)) {
    throw new TypeError('computeVsChromeMetrics: domEvidence.textBoxes (real DOM getBoundingClientRect text boxes) required');
  }
  const candidate = pngLike(PNG, candidatePath);
  const golden = pngLike(PNG, goldenPath);
  if (candidate.width !== golden.width || candidate.height !== golden.height) {
    throw new Error(`vsChrome dimension mismatch at DPR=${dpr}: candidate ${candidate.width}x${candidate.height} vs golden ${golden.width}x${golden.height}`);
  }
  const scale = candidate.width / VIEWPORT.width;
  // R1 P2-1: a text box fully clipped by an overflow:hidden ancestor (the
  // cardTile scissor wrapper / #stage) paints no glyphs in either image, so
  // it must not enter ink/inkMass/paint masking at all. Visible tight rects
  // are intersected with every clipping ancestor; fully clipped boxes are
  // skipped and disclosed via clippedTextBoxes (count + ids). Text-content
  // cross-checks elsewhere keep using the full textBoxes list.
  const clippedTextBoxes = [];
  const visibleTextBoxes = [];
  for (const t of domEvidence.textBoxes) {
    const hasTight = Array.isArray(t.textRect) && t.textRect.length === 4
      && t.textRect.every(isFiniteNumber) && t.textRect[2] > 0 && t.textRect[3] > 0;
    const baseRect = hasTight ? t.textRect : [t.x, t.y, t.width, t.height];
    const visible = Array.isArray(t.clipRects) && t.clipRects.length > 0
      ? clipVisibleRect(baseRect, t.clipRects)
      : (Array.isArray(baseRect) && baseRect.every(isFiniteNumber) && baseRect[2] > 0 && baseRect[3] > 0 ? baseRect : null);
    if (!visible) {
      const fullyClipped = hasTight && Array.isArray(t.clipRects) && t.clipRects.length > 0;
      clippedTextBoxes.push({ id: t.id, reason: fullyClipped ? 'fully-clipped by overflow:hidden ancestor' : 'invalid text rect' });
      continue;
    }
    visibleTextBoxes.push({ ...t, visibleTextRect: visible, hasTightVisible: hasTight });
  }
  // textRects must be the tight glyph rect (t.textRect * scale), matching the
  // official render-golden corpus (tight glyph boxes, not the element box).
  // The DOM text container box equals its pill/ring sibling box, so whitening
  // the container would mask real ring/pill differences. Container fallback
  // only when textRect is missing/invalid, disclosed via textRectFallbackCount.
  let textRectFallbackCount = 0;
  const textNodes = visibleTextBoxes.map((t) => {
    if (!t.hasTightVisible) textRectFallbackCount += 1;
    const rect = [
      t.visibleTextRect[0] * scale, t.visibleTextRect[1] * scale,
      t.visibleTextRect[2] * scale, t.visibleTextRect[3] * scale,
    ];
    return { path: t.id, textRects: [rect] };
  });
  const paintBlob = computePaintBlob(candidate, golden, {
    pixelmatch,
    golden: { nodes: textNodes },
  });
  const inkResult = computeInkShift({ nodes: textNodes }, candidate, { referencePng: golden, text: true });
  // Ink-mass line bands must cover the painted glyphs: x = visible textRect
  // left, width = visible textRect width (the actual rendered text run), NOT
  // the full container box. The baseline comes from the same canvas font
  // metrics fixture the DOM evidence collected (fontBoundingBoxAscent), so the
  // band tracks the glyph row.
  const goldenNodes = visibleTextBoxes.map((t) => ({
    path: t.id,
    style: { fontSize: `${t.fontSizeCss * scale}px`, opacity: 1 },
    lines: [{ x: t.visibleTextRect[0] * scale, baseline: t.baselineCss * scale, width: t.visibleTextRect[2] * scale, text: t.text }],
  }));
  const inkMassResult = computeInkMass(goldenNodes, candidate, golden, { text: true });
  const textRectsCount = textNodes.reduce((n, node) => n + node.textRects.length, 0);
  return {
    paint: paintBlob.paint,
    blob: paintBlob.largest,
    ink: inkResult.enabled ? inkResult.shiftWorst : null,
    inkMass: inkMassResult.enabled ? inkMassResult.inkMassWorst : null,
    textRectsCount,
    evaluatedInkMassBands: inkMassResult.evaluatedBands,
    skippedLowMassBands: inkMassResult.skippedLowMassBands,
    inkMassRows: inkMassResult.rows,
    inkMassSkippedWorst: inkMassResult.inkMassSkippedWorst,
    textMaskedCount: paintBlob.textMaskedCount,
    diffPixels: paintBlob.diffPixels,
    edgeMaskedCount: paintBlob.edgeMaskedCount,
    inkSamples: inkResult.samples,
    centroidWorst: inkResult.centroidWorst,
    textRectFallbackCount,
    clippedTextBoxes,
    clippedTextBoxCount: clippedTextBoxes.length,
    textRectShape: 'tight glyph rect clipped to visible ancestor overflow (visibleTextRect * scale); container-box fallback only when tight rect missing/invalid (see textRectFallbackCount); fully clipped boxes skipped (see clippedTextBoxes)',
    note: 'paint/blob whiten tight DOM glyph textRects (pad=1) per official render-golden order; ink/inkMass computed on raw screenshots before masking. ink is in device px (official profileOf operates on screenshot pixels). Text boxes fully clipped by overflow:hidden ancestors (cardTile scissor / #stage) are skipped and disclosed via clippedTextBoxes so empty rects cannot manufacture ink shifts or mask pill/elixir differences.',
  };
}

export function computeIrVsOldMetrics({ PNG, irPath, oldPath }) {
  const ir = pngLike(PNG, irPath);
  const oldP = pngLike(PNG, oldPath);
  if (ir.width !== oldP.width || ir.height !== oldP.height) {
    throw new Error(`irVsOld dimension mismatch: IR ${ir.width}x${ir.height} vs old ${oldP.width}x${oldP.height}`);
  }
  const stats = computeIrVsOld(ir, oldP, { maxSamples: 8 });
  return {
    deltaGt4: stats.diffGt4Pixels,
    maxDelta: stats.maxDelta,
    diffPixels: stats.diffAnyPixels,
    blobs: stats.blobs,
    topDiffSamples: stats.topDiffSamples,
  };
}

// --------------------------------------------------------------- evidence assembly

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

// Assemble the adapter input { manifest, box, vsChrome, irVsOld } from per-DPR raw
// captures. Arms recorded in `blockers` are omitted (adapter then fails closed with
// missing-evidence — honest, never zero-filled). Environment objects are the same
// measured manifest for every arm (same-browser-run identity).
//
// M335 seam: an optional `golden` descriptor lets a caller that consumed an
// OFFICIAL golden corpus (docs/06 §2.1/§2.4, tools/m1/official-golden-capture.mjs)
// declare it instead of the runner-authored DOM mirror:
//   golden = { kind: 'official-golden', source: '<non-empty origin string>',
//              environment: <formal env manifest recorded by the golden capture> }
// The golden environment must be formal-clean AND share the exact formal
// identity (os.platform + full Chrome version + GPU fingerprint) of
// `environment` (assertSameFormalEnv); mismatches throw. Omitting `golden`
// keeps the existing dom-mirror disclosure unchanged for current callers.
export function assembleVisualEvidence({ environment, perDpr, golden = null }) {
  const manifestCheck = validateM1FormalEnvManifest(environment);
  if (!manifestCheck.ok) {
    throw new Error(`assembleVisualEvidence: environment is not formal-clean: ${manifestCheck.errors.map((e) => `${e.code}@${e.path}`).join(', ')}`);
  }
  const env = cloneJson(environment);
  let goldenKind = GOLDEN_KIND_DOM_MIRROR;
  let goldenSource = 'runner-authored DOM mirror of the frozen preset scene, rendered by the local Chrome DOM engine in this run (same-browser synthetic reference); NOT the official golden corpus of docs/06 §2.1/§2.4 — the formal gate still requires an official golden on the same game source';
  let goldenEnv = env;
  if (golden !== null && golden !== undefined) {
    if (typeof golden !== 'object' || Array.isArray(golden)) {
      throw new Error('assembleVisualEvidence: golden descriptor must be an object');
    }
    if (golden.kind !== 'official-golden') {
      throw new Error(`assembleVisualEvidence: golden.kind must be 'official-golden' (got ${JSON.stringify(golden.kind)})`);
    }
    if (typeof golden.source !== 'string' || golden.source.length === 0) {
      throw new Error('assembleVisualEvidence: official golden requires a non-empty golden.source');
    }
    const goldenEnvRaw = golden.environment === undefined ? environment : golden.environment;
    const goldenCheck = validateM1FormalEnvManifest(goldenEnvRaw);
    if (!goldenCheck.ok) {
      throw new Error(`assembleVisualEvidence: golden environment is not formal-clean: ${goldenCheck.errors.map((e) => `${e.code}@${e.path}`).join(', ')}`);
    }
    const same = assertSameFormalEnv([{ name: 'manifest', env: environment }, { name: 'golden', env: goldenEnvRaw }]);
    if (!same.ok) {
      throw new Error(`assembleVisualEvidence: golden environment does not match manifest environment: ${same.errors.map((e) => `${e.code}@${e.path}: ${e.message}`).join('; ')}`);
    }
    goldenKind = 'official-golden';
    goldenSource = golden.source;
    goldenEnv = cloneJson(goldenEnvRaw);
  }
  const pick = (arm) => {
    const out = {};
    for (const dpr of [1, 2]) {
      if (perDpr?.[dpr]?.[arm]) out[dpr] = perDpr[dpr][arm];
    }
    return out;
  };
  const boxPerDpr = pick('box');
  const vsPerDpr = pick('vsChrome');
  const irPerDpr = pick('irVsOld');
  const input = { manifest: env };
  if (Object.keys(boxPerDpr).length > 0) {
    input.box = { source: M1_BOX_SOURCE, environment: env, perDpr: boxPerDpr };
  }
  if (Object.keys(vsPerDpr).length > 0) {
    input.vsChrome = {
      goldenProvenance: M1_GOLDEN_PROVENANCE,
      goldenKind,
      goldenSource,
      goldenEnvironment: goldenEnv,
      perDpr: vsPerDpr,
    };
  }
  if (Object.keys(irPerDpr).length > 0) {
    input.irVsOld = { arm: M1_IRVSOLD_ARM, settled: true, environment: env, perDpr: irPerDpr };
  }
  return input;
}


// --------------------------------------------------------------- slot discipline (docs/10 §3.2)

function resolveMainRoot() {
  if (process.env.M35_REMOTE_LINUX === '1') return AUDIT_DIR;
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: AUDIT_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return common ? path.dirname(common) : path.resolve(AUDIT_DIR, '..');
  } catch {
    return path.resolve(AUDIT_DIR, '..');
  }
}

function listActiveSlots(slotsDir) {
  if (!fs.existsSync(slotsDir)) return [];
  return fs.readdirSync(slotsDir).filter((name) => {
    if (name.startsWith('released')) return false;
    if (name.includes('.released-')) return false;
    return name.endsWith('.lock');
  }).sort();
}

async function acquireSlotLock({ mainRoot, pollMs, maxWaitMs, log }) {
  const slotsDir = path.join(mainRoot, '.team', 'slots');
  const chromeLockPath = path.join(mainRoot, '.team', 'chrome.lock');
  if (!fs.existsSync(slotsDir)) throw new Error(`slots dir missing: ${slotsDir}`);
  const startMs = Date.now();
  const pid = process.pid;
  for (;;) {
    const chromeLockExists = fs.existsSync(chromeLockPath);
    const activeBefore = listActiveSlots(slotsDir);
    if (!chromeLockExists && activeBefore.length < 2) {
      const name = `slot-audit-m264-visual-evidence-${pid}.lock`;
      const lockPath = path.join(slotsDir, name);
      const body = [
        'owner=audit-m264-visual-evidence',
        'task=M264-m1-visual-evidence-browser-capture',
        `pid=${pid}`,
        `start=${new Date().toISOString()}`,
        '',
      ].join('\n');
      let fd = null;
      try {
        fd = fs.openSync(lockPath, 'wx');
        fs.writeFileSync(fd, body, 'utf8');
        fs.closeSync(fd);
        fd = null;
      } catch (err) {
        if (fd !== null) { try { fs.closeSync(fd); } catch {} }
        if (err && err.code === 'EEXIST') throw new Error(`own stale slot file exists at ${lockPath}; refusing to overwrite`);
        throw err;
      }
      const activeAfter = listActiveSlots(slotsDir);
      if (activeAfter.length <= 2 && !fs.existsSync(chromeLockPath)) {
        return {
          lockPath, lockName: name, slotsDir, chromeLockPath, pid, body,
          acquiredAt: new Date().toISOString(),
          waitedMs: Date.now() - startMs,
          activeSlotsBefore: activeBefore,
          activeSlotsAfter: activeAfter,
        };
      }
      fs.renameSync(lockPath, path.join(slotsDir, `released-${name}-${Date.now()}.lock`));
    }
    const waited = Date.now() - startMs;
    if (waited >= maxWaitMs) {
      throw new Error(`browser slot wait timed out after ${waited}ms: chrome.lock=${fs.existsSync(chromeLockPath)} activeSlots=${activeBefore.join(',')}`);
    }
    log(`waiting for slot (chrome.lock=${chromeLockExists}, activeSlots=${activeBefore.length}: ${activeBefore.join(', ')}); retry in ${pollMs}ms`);
    await sleep(pollMs);
  }
}

function releaseSlotLock(info) {
  if (!info || !fs.existsSync(info.lockPath)) return { released: false, reason: 'slot lock already missing' };
  const content = fs.readFileSync(info.lockPath, 'utf8');
  if (!content.includes(`pid=${info.pid}`) || !content.includes('task=M264-m1-visual-evidence-browser-capture')) {
    return { released: false, reason: 'slot lock content mismatch — left untouched' };
  }
  const targetName = `released-${info.lockName}-${Date.now()}.lock`;
  fs.renameSync(info.lockPath, path.join(info.slotsDir, targetName));
  return { released: true, renamedTo: targetName, lockExistsAfterRelease: fs.existsSync(info.lockPath) };
}

function countChromeProcesses() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq chrome.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.split(/\r?\n/).filter((line) => /"chrome\.exe"/i.test(line)).length;
  } catch {
    return null;
  }
}

function resolveChromeExecutable(explicit) {
  const candidates = [
    explicit,
    process.env.CHROME || '',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function loadModules(mainRoot) {
  const candidates = [
    path.join(mainRoot, 'typora-wt-audit', 'package.json'),
    process.env.AUDIT_NODE_MODULES_DIR ? path.join(process.env.AUDIT_NODE_MODULES_DIR, 'playwright', 'package.json') : '',
  ].filter(Boolean);
  let lastErr = null;
  for (const pkgMarker of candidates) {
    try {
      const req = createRequire(pkgMarker);
      const playwright = req('playwright');
      const pngjs = req('pngjs');
      const pmMod = req('pixelmatch');
      return {
        chromium: playwright.chromium,
        PNG: pngjs.PNG,
        pixelmatch: typeof pmMod === 'function' ? pmMod : pmMod.default,
        versions: {
          playwright: req('playwright/package.json').version,
          pngjs: req('pngjs/package.json').version,
          pixelmatch: req('pixelmatch/package.json').version,
        },
        resolvedFrom: pkgMarker,
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`unable to resolve playwright/pngjs/pixelmatch from typora-wt-audit: ${lastErr && lastErr.message ? lastErr.message : String(lastErr)}`);
}

// --------------------------------------------------------------- static server (127.0.0.1 only)

function startStaticServer({ rootDir, fontAbsPath, domHtmlByPath }) {
  const resolvedRoot = path.resolve(rootDir);
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      if (url.pathname === FONT_ROUTE) {
        if (!fontAbsPath || !fs.existsSync(fontAbsPath) || !fs.statSync(fontAbsPath).isFile()) {
          res.writeHead(404); res.end('font not configured'); return;
        }
        const data = fs.readFileSync(fontAbsPath);
        res.writeHead(200, {
          'Content-Type': path.extname(fontAbsPath).toLowerCase() === '.ttc' ? 'font/collection' : 'font/ttf',
          'Cache-Control': 'no-store',
          'Content-Length': data.byteLength,
        });
        res.end(data);
        return;
      }
      if (domHtmlByPath && Object.prototype.hasOwnProperty.call(domHtmlByPath, url.pathname)) {
        const data = Buffer.from(domHtmlByPath[url.pathname], 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': data.byteLength });
        res.end(data);
        return;
      }
      const rel = decodeURIComponent(url.pathname === '/' ? '/prototypes/mountir/index.html' : url.pathname);
      const target = path.resolve(resolvedRoot, `.${rel}`);
      if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) { res.writeHead(403); res.end('forbidden'); return; }
      const ext = path.extname(target).toLowerCase();
      if (!MIME[ext]) { res.writeHead(403); res.end('extension not served'); return; }
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) { res.writeHead(404); res.end('not found'); return; }
      const data = fs.readFileSync(target);
      res.writeHead(200, { 'Content-Type': MIME[ext], 'Cache-Control': 'no-store', 'Content-Length': data.byteLength });
      res.end(data);
    } catch (err) {
      res.writeHead(500);
      res.end(String(err && err.message ? err.message : err));
    }
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        server,
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function guardLocalRoute(page) {
  return page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:') || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    return route.abort();
  });
}

// Fonts actually used by the DOM mirror on this machine (document.fonts sweep).
// Falls back to a measured canvas advance fingerprint if document.fonts is empty.
const FONT_FINGERPRINT_SOURCE = `document.fonts families in {${FONT_FAMILIES.join(', ')}} intersected with loaded fonts; canvas measureText advance fingerprint for 'M264-font-fingerprint-0123456789iIl1'`;

async function collectEnvironment(page) {
  return page.evaluate(async (families) => {
    const gl = document.createElement('canvas').getContext('webgl2');
    let gpu = { vendor: null, renderer: null, unmaskedVendor: null, unmaskedRenderer: null };
    let webgl2 = Boolean(gl);
    if (gl) {
      const debugExt = gl.getExtension('WEBGL_debug_renderer_info');
      gpu = {
        vendor: gl.getParameter(gl.VENDOR),
        renderer: gl.getParameter(gl.RENDERER),
        unmaskedVendor: debugExt ? gl.getParameter(debugExt.UNMASKED_VENDOR_WEBGL) : null,
        unmaskedRenderer: debugExt ? gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) : null,
      };
      const locus = gl.getExtension('WEBGL_lose_context');
      if (locus) locus.loseContext();
    }
    let loaded = [];
    try {
      await document.fonts.ready;
      loaded = Array.from(document.fonts).map((f) => f.family);
    } catch { loaded = []; }
    const wanted = families.filter((fam) => loaded.some((f) => String(f).toLowerCase() === fam.toLowerCase()));
    const ctx = document.createElement('canvas').getContext('2d');
    const probe = 'M264-font-fingerprint-0123456789iIl1';
    ctx.font = `bold 24px Consolas, "Courier New", monospace`;
    const advance = ctx.measureText(probe).width;
    return {
      ua: navigator.userAgent,
      platform: navigator.platform,
      gpu,
      webgl2,
      loadedFamilies: Array.from(new Set(loaded)).sort(),
      wantedFamilies: wanted,
      canvasAdvanceFingerprint: { probe, font: 'bold 24px Consolas, "Courier New", monospace', advance },
      dprNow: window.devicePixelRatio || 1,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    };
  }, FONT_FAMILIES);
}

export const GOLDEN_KIND_DOM_MIRROR = 'dom-mirror';
export const GOLDEN_SOURCE_DOM_MIRROR = DOM_MIRROR_TEXT_GOLDEN_SOURCE;

// Environment manifest values are DERIVED from the live run (process.platform,
// os.arch(), the DPRs actually captured, the launch headless flag), never
// hardcoded: on a non-Windows host the formal-env validator will then fail
// closed instead of silently passing a fake win32/x64 identity.
export function buildEnvironmentManifest({ rawEnv, chromeVersion, dprReadbacks, fontEvidence, capturedDprs, headless }) {
  const dprs = Array.isArray(capturedDprs) && capturedDprs.length > 0 ? capturedDprs.slice() : Object.keys(dprReadbacks || {}).map(Number);
  return {
    os: { platform: process.platform, arch: os.arch() },
    chrome: { version: chromeVersion, headless: Boolean(headless) },
    gpu: rawEnv.gpu,
    viewport: { width: VIEWPORT.width, height: VIEWPORT.height },
    dprs,
    fonts: [
      {
        fontKey: 'm264-dom-mirror-fonts',
        families: rawEnv.wantedFamilies,
        loadedFamilies: rawEnv.loadedFamilies,
        canvasAdvanceFingerprint: rawEnv.canvasAdvanceFingerprint,
        source: FONT_FINGERPRINT_SOURCE,
      },
      ...(fontEvidence ? [fontEvidence] : []),
    ],
    dprReadbacks,
    webgl2: rawEnv.webgl2,
    userAgent: rawEnv.ua,
    platform: rawEnv.platform,
  };
}

// One mountIR page (prototype or own-rust): mount frozen scene, apply frozen updates,
// run 2 warmup rAF frames, collect SETTLE_COLLECT_FRAMES frames, screenshot settled state.
// Returns { boxes, frames, settle, pageErrors, kernelModeLive }.
async function captureMountirArm({ browser, origin, protoPath, dpr, scenario, shotPath }) {
  const context = await browser.newContext({ viewport: { ...VIEWPORT }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err && err.message ? err.message : err)));
  await guardLocalRoute(page);
  try {
    await page.goto(`${origin}${protoPath}`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__mountIRReady === true || Boolean(window.__mountIRBootError), null, { timeout: 30000 });
    const bootError = await page.evaluate(() => window.__mountIRBootError || null);
    if (bootError) throw new Error(`mountIR page boot failed at DPR=${dpr}: ${bootError}`);
    const result = await page.evaluate(async (input) => {
      const harness = window.__mountIR;
      if (!harness) throw new Error('window.__mountIR harness missing after ready');
      await harness.ready;
      const mountRes = harness.mountIR(input.bundle, input.instances, { dpr: window.devicePixelRatio || 1 });
      for (const u of input.updates) {
        const r = harness.updateSlot(u.key, u.slot, u.value);
        if (r.tier !== 1) throw new Error(`updateSlot rejected ${u.key}.${u.slot} tier=${r.tier}`);
      }
      for (let w = 0; w < 2; w += 1) await harness.runNextRafFrame('m264-warmup');
      const frames = [];
      for (let i = 0; i < input.collectFrames; i += 1) {
        const f = await harness.runNextRafFrame('m264-settle-collect');
        frames.push({
          instancesDrawn: f.instancesDrawn,
          drawCallsTotal: f.drawCallsTotal,
          bufferSubDataCalls: f.bufferSubDataCalls,
          frameMs: f.frameMs,
        });
      }
      const rawBoxes = harness.drawPlan.getLogicalBoxes();
      const slotsByKey = {};
      for (const inst of input.instances) slotsByKey[inst.key] = harness.drawPlan.getLogicalSlotValues(inst.key);
      const canvasEl = document.querySelector('canvas');
      const backingStore = canvasEl ? { width: canvasEl.width, height: canvasEl.height } : null;
      return {
        rawBoxes,
        slotsByKey,
        backingStore,
        frames,
        kernelModeLive: window.__mountIRKernelMode || harness.kernelMode || null,
        inventory: mountRes.info.inventory,
        counters: harness.ownKernelController ? harness.ownKernelController.getKernelCounters() : null,
      };
    }, { bundle: scenario.bundle, instances: scenario.instances, updates: scenario.updates, collectFrames: SETTLE_COLLECT_FRAMES });
    await page.screenshot({ path: shotPath });
    return { ...result, pageErrors };
  } finally {
    await context.close();
  }
}

// Official Chrome DOM mirror page: collect getBoundingClientRect boxes + text evidence,
// screenshot the golden. Also proves the page itself renders (non-blank pixel probe).
// M297 vertical calibration (in-page, before measuring): each per-slot span is
// flex-centered inside its quad box, whose glyph baseline then follows the CSS
// line box rather than the atlas quad. M315: the target stays the design layout
// baseline (data-slot-design-baseline = designStartY + ATLAS_BASELINE_OFFSET*scale);
// Chrome's rasterizer paints DOM text baselines on whole CSS px at
// round(designBaseline), and mountIR snaps its glyph quad baseline to the same
// integer baselineY (computeGlyphQuadSnap) so candidate and golden glyph baselines
// coincide while the mirror's measured textRect/baselineCss stay unchanged.
// Legacy markup without data-slot-design-baseline falls back to
// startY + (ATLAS_CELL_H/2 + ATLAS_FONT_SIZE*0.35)*scale.
async function captureDomMirrorArm({ browser, origin, dpr, shotPath, elementsOutPath }) {
  const context = await browser.newContext({ viewport: { ...VIEWPORT }, deviceScaleFactor: dpr });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err && err.message ? err.message : err)));
  await guardLocalRoute(page);
  try {
    await page.goto(`${origin}/__m264-dom-mirror-${dpr}.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => document.readyState === 'complete' && document.fonts.ready.then(() => true), null, { timeout: 30000 }).catch(() => {});
    const evidence = await page.evaluate(async (calibration) => {
      await document.fonts.ready;
      const stage = document.getElementById('stage');
      const base = stage.getBoundingClientRect();
      // M297 vertical calibration: nudge each slot span so its measured
      // alphabetic baseline matches the atlas-quad baseline position.
      const corrections = [];
      {
        const probe = document.createElement('canvas').getContext('2d');
        for (const span of document.querySelectorAll('[data-glyph-slot]')) {
          const holder = span.parentElement;
          if (!holder) continue;
          const fontSize = Number(holder.getAttribute('data-font-size-css') || 0)
            || Number.parseFloat(getComputedStyle(span).fontSize) || 20;
          const startY = Number(holder.getAttribute('data-slot-start-y') || NaN);
          const quadH = Number(holder.getAttribute('data-slot-quad-h') || NaN);
          const designBaselineAttr = holder.getAttribute('data-slot-design-baseline');
          const designBaseline = designBaselineAttr !== null && designBaselineAttr !== '' ? Number(designBaselineAttr) : NaN;
          if (!Number.isFinite(startY) || !Number.isFinite(quadH) || !(fontSize > 0)) continue;
          probe.font = `bold ${fontSize}px Consolas, "Courier New", monospace`;
          const ch = span.textContent || '';
          const m = probe.measureText(ch);
          // Font ascent is the baseline offset from the textRect top the
          // engine paints (strut-based), whereas actualBoundingBoxAscent is
          // the ink top of this single glyph. Using the ink ascent
          // overshoots by the cap-height gap (~0.35*fontSize); the font
          // ascent keeps the painted baseline on the atlas target.
          const fontAscent = typeof m.fontBoundingBoxAscent === 'number' && Number.isFinite(m.fontBoundingBoxAscent)
            ? m.fontBoundingBoxAscent : null;
          if (fontAscent === null) continue;
          const scale = fontSize / calibration.atlasFontSize;
          const range = document.createRange();
          range.selectNodeContents(span);
          const gr = range.getBoundingClientRect();
          if (!(gr.height > 0)) continue;
          // R1 P2-3: both baselines in stage space (startY is stage-relative;
          // the range top is converted with base.top). The in-page mirror of
          // computeVerticalCorrectionPx keeps the two implementations from
          // drifting apart; the shared helper is unit-tested in Node.
          // M315: Chrome DOM paints the text baseline on Math.round(range.top +
          // fontAscent) (whole CSS px; measured Chrome 159 DPR1/DPR2). The mirror
          // calibrates each span to the design layout baseline (data-slot-design-baseline,
          // the M297 target) so the measured textRect/baselineCss stay unchanged; Chrome
          // then rasterizes the glyph baseline at baselineY = round(designBaseline), the
          // same integer mountIR snaps its glyph quad baseline to.
          const targetBaseline = Number.isFinite(designBaseline) ? designBaseline : startY + calibration.atlasBaselineOffset * scale;
          const currentBaseline = (gr.top - base.top) + fontAscent;
          const dy = Math.round((targetBaseline - currentBaseline) * 100) / 100;
          if (Math.abs(dy) >= 0.01) {
            const curTop = Number.parseFloat(span.style.top) || 0;
            span.style.top = `${curTop + dy}px`;
            corrections.push({ slot: span.getAttribute('data-glyph-slot'), dy });
          }
        }
      }
      const boxes = [];
      const textBoxes = [];
      for (const el of document.querySelectorAll('[data-box-id]')) {
        const r = el.getBoundingClientRect();
        const id = el.getAttribute('data-box-id');
        const kind = el.getAttribute('data-box-kind') || 'vector';
        const rect = [r.left - base.left, r.top - base.top, r.right - base.left, r.bottom - base.top];
        boxes.push({ id, kind, rect, text: kind === 'text' ? el.textContent : undefined });
        if (kind === 'text') {
          const cs = getComputedStyle(el);
          // M297: the container carries no font-size (spans do); prefer the
          // emitted data-font-size-css, fall back to the first span's
          // computed size, then the container's for legacy shapes.
          const firstSpan = el.querySelector('[data-glyph-slot]');
          const fontSizeCss = Number(el.getAttribute('data-font-size-css') || NaN)
            || (firstSpan ? Number.parseFloat(getComputedStyle(firstSpan).fontSize) : NaN)
            || parseFloat(cs.fontSize) || 16;
          // M297: tight rect is the union of the per-slot glyph range rects
          // (mounted geometry), still a real DOM measurement — never the
          // container box, so paint/blob stay sensitive to ring/pill bands
          // outside the glyphs (P1-1 anti-masking kept).
          let union = null;
          for (const span of el.querySelectorAll('[data-glyph-slot]')) {
            const sr = document.createRange();
            sr.selectNodeContents(span);
            const br = sr.getBoundingClientRect();
            if (!(br.width > 0 && br.height > 0)) continue;
            if (!union) union = { left: br.left, top: br.top, right: br.right, bottom: br.bottom };
            else {
              union.left = Math.min(union.left, br.left);
              union.top = Math.min(union.top, br.top);
              union.right = Math.max(union.right, br.right);
              union.bottom = Math.max(union.bottom, br.bottom);
            }
          }
          let textRect;
          let baselineCss;
          if (union) {
            textRect = {
              left: union.left, top: union.top,
              width: union.right - union.left, height: union.bottom - union.top,
              bottom: union.bottom,
            };
          } else {
            const range = document.createRange();
            range.selectNodeContents(el);
            textRect = range.getBoundingClientRect();
          }
          baselineCss = textRect.bottom - base.top;
          try {
            const probe = document.createElement('canvas').getContext('2d');
            probe.font = `bold ${fontSizeCss}px Consolas, "Courier New", monospace`;
            const m = probe.measureText(el.textContent || '');
            // Alphabetic baseline = tight-rect top + font ascent (the same
            // strut measure the calibration used); fall back to the
            // tight-rect bottom when font metrics are absent.
            const fontAscent = typeof m.fontBoundingBoxAscent === 'number' && Number.isFinite(m.fontBoundingBoxAscent)
              ? m.fontBoundingBoxAscent : null;
            if (fontAscent !== null) {
              baselineCss = textRect.top - base.top + fontAscent;
            }
          } catch {}
          // R1 P2-1: ancestor clipping boxes (overflow:hidden ancestors up to
          // #stage, stage-relative) so fully clipped text (e.g. below-deck
          // card levelTexts outside the cardTile scissor) can be intersected
          // away instead of polluting ink/inkMass/paint masking.
          const clipRects = [];
          for (let anc = el.parentElement; anc && anc !== document.body; anc = anc.parentElement) {
            const csAnc = getComputedStyle(anc);
            if (csAnc.overflow !== 'visible' || csAnc.overflowX !== 'visible' || csAnc.overflowY !== 'visible') {
              const ar = anc.getBoundingClientRect();
              if (ar.width > 0 && ar.height > 0) {
                clipRects.push([ar.left - base.left, ar.top - base.top, ar.width, ar.height]);
              }
            }
            if (anc.id === 'stage') break;
          }
          textBoxes.push({
            id,
            x: rect[0], y: rect[1], width: rect[2] - rect[0], height: rect[3] - rect[1],
            text: el.textContent || '',
            fontSizeCss,
            baselineCss,
            textWidthCss: (textRect.width > 0 ? textRect.width : r.width),
            clipRects,
            textRect: [textRect.left - base.left, textRect.top - base.top, textRect.width, textRect.height],
            slotGeometry: {
              baseX: Number(el.getAttribute('data-slot-base-x')),
              startY: Number(el.getAttribute('data-slot-start-y')),
              quadW: Number(el.getAttribute('data-slot-quad-w')),
              quadH: Number(el.getAttribute('data-slot-quad-h')),
              stepX: Number(el.getAttribute('data-slot-step-x')),
              maxChars: Number(el.getAttribute('data-slot-max-chars')),
            },
          });
        }
      }
      // R1 P2-1 (in-page): compute which text boxes are fully clipped so the
      // disclosure travels with the arm (arms.dom), not only with vsChrome.
      const clippedTextBoxesRaw = [];
      for (const t of textBoxes) {
        if (!Array.isArray(t.clipRects) || t.clipRects.length === 0) continue;
        let visible = [...t.textRect];
        for (const c of t.clipRects) {
          const x0 = Math.max(visible[0], c[0]);
          const y0 = Math.max(visible[1], c[1]);
          const x1 = Math.min(visible[0] + visible[2], c[0] + c[2]);
          const y1 = Math.min(visible[1] + visible[3], c[1] + c[3]);
          visible = (x1 > x0 && y1 > y0) ? [x0, y0, x1 - x0, y1 - y0] : null;
          if (!visible) break;
        }
        if (!visible) clippedTextBoxesRaw.push({ id: t.id, reason: 'fully-clipped by overflow:hidden ancestor', textRect: t.textRect, clipRects: t.clipRects });
      }
      return { boxes, textBoxes, dprNow: window.devicePixelRatio || 1, innerWidth: window.innerWidth, innerHeight: window.innerHeight, verticalCorrections: corrections, clippedTextBoxes: clippedTextBoxesRaw };
    }, { atlasFontSize: ATLAS_FONT_SIZE, atlasBaselineOffset: ATLAS_BASELINE_OFFSET });
    await page.screenshot({ path: shotPath });
    if (elementsOutPath) fs.writeFileSync(elementsOutPath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    return { ...evidence, pageErrors };
  } finally {
    await context.close();
  }
}


// --------------------------------------------------------------- main capture flow

async function runCapture(args) {
  const outDir = resolveCaptureOutDir(args.outDir, { allowReportsWrite: args.allowReportsWrite });
  fs.mkdirSync(outDir, { recursive: true });
  const shotsDir = path.join(outDir, 'screenshots');
  fs.mkdirSync(shotsDir, { recursive: true });

  const mainRoot = resolveMainRoot();
  const gitCommonDir = (() => {
    try {
      return execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
        cwd: AUDIT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    } catch { return ''; }
  })();
  let branch = 'unknown';
  let baseHead = 'unknown';
  try {
    branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: AUDIT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    baseHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: AUDIT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {}

  const modules = loadModules(mainRoot);
  const chromeExecutable = resolveChromeExecutable(args.chromePath);
  const chromeCountBefore = countChromeProcesses();

  const scenario = buildFrozenScenario();
  const slotValuesByKey = effectiveSlotValues(scenario.bundle, scenario.instances, scenario.updates);
  // M318: each DPR gets DOM mirror geometry matching the candidate's per-DPR plan.
  const domHtmlByPath = {
    '/__m264-dom-mirror.html': buildDomMirrorHtml({ bundle: scenario.bundle, instances: scenario.instances, slotValuesByKey, dpr: 1 }),
    '/__m264-dom-mirror-1.html': buildDomMirrorHtml({ bundle: scenario.bundle, instances: scenario.instances, slotValuesByKey, dpr: 1 }),
    '/__m264-dom-mirror-2.html': buildDomMirrorHtml({ bundle: scenario.bundle, instances: scenario.instances, slotValuesByKey, dpr: 2 }),
  };

  const ownRustAssets = resolveOwnRustAssets({ kernelMode: 'own-rust', fontPath: args.fontPath || undefined });
  const ownRustProtoPath = ownRustAssets.protoPath;
  const prototypeProtoPath = '/prototypes/mountir/index.html';

  const results = {
    schema: 'audit-m264-visual-evidence-capture/1',
    kind: 'audit-m264-visual-evidence-capture',
    generatedAt: new Date().toISOString(),
    windowDeclaration: '本机 Windows Chrome 非独占参考窗实采（占 1 个 .team/slots slot，不持 .team/chrome.lock）；非正式效能窗，产物只写 gitignored out/m264-visual-evidence/。',
    windowValid: false,
    exclusiveWindow: false,
    chromeLockHeld: false,
    chromeLockTouched: false,
    environment: {
      mainRoot,
      gitCommonDir: gitCommonDir || null,
      branch,
      baseHead,
      auditDir: AUDIT_DIR,
      platform: process.platform,
      release: os.release(),
      node: process.version,
      host: os.hostname(),
      kernelMode: 'own-rust',
      ownRust: ownRustAssets.ownRust,
      chromeExecutable: chromeExecutable || 'playwright-default',
      modules: modules.versions,
      resolvedModulesFrom: modules.resolvedFrom,
    },
    scenario: {
      viewport: VIEWPORT,
      instanceCount: scenario.instances.length,
      updates: scenario.updates,
      settleProtocol: `2 warmup rAF + ${SETTLE_COLLECT_FRAMES} rAF collect; settled = last ${SETTLE_REQUIRED_STABLE_FRAMES} consecutive frames with bufferSubDataCalls=0 and constant (instancesDrawn, drawCallsTotal); cross-arm (instancesDrawn, drawCallsTotal) equality required between own-rust and prototype arms before irVsOld metrics (fail-closed)`,
      boxPairing: 'stable id `${componentKey}:${nodeId}[:track|:fill]`, glyph quads excluded (no DOM counterpart) disclosed via glyphExcluded; DOM text container boxes excluded from vector pairing disclosed via textReferenceExcluded; text content compared for real by compareTextContents (DOM textBoxes[].text vs mountIR getLogicalSlotValues text slots, node->slot mapping) and emitted as textMismatches',
      goldenKind: GOLDEN_KIND_DOM_MIRROR,
      goldenSource: GOLDEN_SOURCE_DOM_MIRROR,
      domMirror: 'in-memory HTML rendered by official Chrome DOM engine; progress fill width = w*fround(p) via computeProgressFillRect and fill border-radius = node.radii inside the overflow:hidden rounded track (M312, mirrors draw-plan fill radii); text = preset slot values as per-character absolute spans positioned by computeTextSlotGeometry (quadW/quadH/stepX/baseX/startY/designBaseline/baselineY, Consolas bold atlas font) with in-page baseline calibration to the design layout baseline designBaseline (M315; Chrome rasterizes DOM text baselines on whole CSS px at round(designBaseline) and mountIR snaps its glyph quad baseline to the same integer baselineY; legacy markup falls back to the M297 atlas-quad target; see buildDomMirrorHtml header). M318: on even integer DPRs the mirror resolves the same native-size atlas page plan as the engine (quadW=(cellW-1)/dpr, quadH=(cellH-1)/dpr, design glyph centers and baselines preserved; per-DPR DOM HTML is served at /__m264-dom-mirror-<dpr>.html). Text boxes fully clipped by overflow:hidden ancestors (#stage / cardTile scissor) paint no glyphs in either image and are skipped from ink/inkMass/paint masking, disclosed via per-DPR clippedTextBoxes (R1 P2-1); ink on the remaining painted text is the true residual (M297 R1 re-measure: <=0.68 DPR1 / <=1.41 DPR2 on visible text; the old 4.0/3.0 came from clipped empty rects).',
    },
    slot: null,
    perDpr: {},
    blockers: [],
    adapter: null,
    assembledInput: null,
    cleanup: {},
    fatalError: null,
  };

  let lockInfo = null;
  let serverHandle = null;
  let browser = null;
  const rawEnvPages = [];
  try {
    lockInfo = await acquireSlotLock({
      mainRoot,
      pollMs: args.lockPollMs,
      maxWaitMs: args.lockMaxWaitMs,
      log: (m) => console.log(`[slot] ${m}`),
    });
    results.slot = {
      lockName: lockInfo.lockName,
      pid: lockInfo.pid,
      acquiredAt: lockInfo.acquiredAt,
      waitedMs: lockInfo.waitedMs,
      activeSlotsBefore: lockInfo.activeSlotsBefore,
      activeSlotsAfter: lockInfo.activeSlotsAfter,
      chromeLockHeld: false,
      lockScope: 'local-windows-.team/slots (non-exclusive reference window)',
    };

    serverHandle = await startStaticServer({
      rootDir: AUDIT_DIR,
      fontAbsPath: ownRustAssets.fontAbsPath,
      domHtmlByPath,
    });
    console.log(`[http] serving ${AUDIT_DIR} at ${serverHandle.origin}`);

    const headless = true;
    const launchOptions = {
      headless,
      args: [
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-default-apps',
        '--disable-sync',
        '--no-first-run',
        '--metrics-recording-only',
      ],
    };
    if (chromeExecutable) launchOptions.executablePath = chromeExecutable;
    browser = await modules.chromium.launch(launchOptions);
    results.browserVersion = browser.version();
    console.log(`[browser] Chromium ${results.browserVersion} launched (1 instance total)`);

    // Environment probe page (DOM mirror context at DPR=1).
    {
      const ctx = await browser.newContext({ viewport: { ...VIEWPORT }, deviceScaleFactor: 1 });
      const page = await ctx.newPage();
      try {
        await page.goto(`${serverHandle.origin}/__m264-dom-mirror-1.html`, { waitUntil: 'load' });
        rawEnvPages.push(await collectEnvironment(page));
      } finally {
        await ctx.close();
      }
    }

    for (const dpr of [1, 2]) {
      console.log(`[capture] DPR=${dpr} (DOM golden + mountIR own-rust + mountIR prototype)`);
      const dprDir = path.join(shotsDir, `dpr${dpr}`);
      fs.mkdirSync(dprDir, { recursive: true });
      const entry = { dpr, arms: {}, pageErrors: [] };

      // -- DOM mirror golden + box reference --
      const domShot = path.join(dprDir, `dpr${dpr}-dom-golden.png`);
      const domEvidence = await captureDomMirrorArm({
        browser, origin: serverHandle.origin, dpr, shotPath: domShot,
        elementsOutPath: path.join(dprDir, `dpr${dpr}-dom-elements.json`),
      });
      entry.pageErrors.push(...domEvidence.pageErrors.map((e) => `dom: ${e}`));
      entry.arms.dom = {
        boxes: domEvidence.boxes.length,
        textBoxes: domEvidence.textBoxes.length,
        clippedTextBoxes: domEvidence.clippedTextBoxes ?? [],
        clippedTextBoxCount: (domEvidence.clippedTextBoxes ?? []).length,
        dprNow: domEvidence.dprNow,
        screenshot: path.relative(outDir, domShot).split(path.sep).join('/'),
        screenshotSha256: sha256Hex(fs.readFileSync(domShot)),
      };

      // -- mountIR own-rust (candidate + box adapted + IR arm) --
      const irShot = path.join(dprDir, `dpr${dpr}-mountir-own-rust.png`);
      const irArm = await captureMountirArm({
        browser, origin: serverHandle.origin, protoPath: ownRustProtoPath, dpr,
        scenario, shotPath: irShot,
      });
      entry.pageErrors.push(...irArm.pageErrors.map((e) => `own-rust: ${e}`));
      const irSettle = evaluateSettled(irArm.frames);
      entry.arms.ownRust = {
        kernelModeLive: irArm.kernelModeLive,
        inventory: irArm.inventory,
        counters: irArm.counters,
        backingStore: irArm.backingStore || null,
        settle: irSettle,
        screenshot: path.relative(outDir, irShot).split(path.sep).join('/'),
        screenshotSha256: sha256Hex(fs.readFileSync(irShot)),
        frames: irArm.frames,
      };

      // -- mountIR prototype JS pipeline (old arm) --
      const oldShot = path.join(dprDir, `dpr${dpr}-mountir-prototype.png`);
      const oldArm = await captureMountirArm({
        browser, origin: serverHandle.origin, protoPath: prototypeProtoPath, dpr,
        scenario, shotPath: oldShot,
      });
      entry.pageErrors.push(...oldArm.pageErrors.map((e) => `prototype: ${e}`));
      const oldSettle = evaluateSettled(oldArm.frames);
      entry.arms.prototype = {
        kernelModeLive: oldArm.kernelModeLive,
        inventory: oldArm.inventory,
        backingStore: oldArm.backingStore || null,
        settle: oldSettle,
        screenshot: path.relative(outDir, oldShot).split(path.sep).join('/'),
        screenshotSha256: sha256Hex(fs.readFileSync(oldShot)),
        frames: oldArm.frames,
      };

      // -- box arm + real text-content cross-check (P1-2) --
      try {
        const annotated = annotateMountirBoxes(irArm.rawBoxes, scenario.bundle, { slotValuesByKey: irArm.slotsByKey || slotValuesByKey });
        const textIdsToExclude = domEvidence.boxes.filter((b) => b.kind === 'text').map((b) => b.id);
        entry.boxPairing = pairBoxesById(domEvidence.boxes, annotated, { textBoxesExcluded: textIdsToExclude });
        const textCheck = compareTextContents(domEvidence.textBoxes, irArm.slotsByKey || slotValuesByKey, scenario.bundle);
        entry.textCheck = textCheck;
        entry.arms.box = {
          compared: entry.boxPairing.compared,
          glyphExcluded: entry.boxPairing.glyphExcluded,
          textReferenceExcluded: entry.boxPairing.textReferenceExcluded,
          maxBoxDelta: entry.boxPairing.maxBoxDelta,
          rectDiffCount: entry.boxPairing.rectDiffCount,
          onlyReference: entry.boxPairing.onlyReference,
          onlyAdapted: entry.boxPairing.onlyAdapted,
          textCompared: textCheck.compared,
          textMismatches: textCheck.textMismatches,
          errors: entry.boxPairing.errors,
          pass: entry.boxPairing.pass && textCheck.pass,
        };
        if (textCheck.mismatches.length > 0) {
          results.blockers.push({ arm: 'box/text', dpr, error: `text content mismatches=${textCheck.textMismatches}: ${textCheck.mismatches.map((m) => `${m.id} dom=${JSON.stringify(m.domText)} slot=${JSON.stringify(m.slotValue)}`).join('; ')}` });
        }
      } catch (err) {
        results.blockers.push({ arm: 'box', dpr, error: String(err && err.message ? err.message : err) });
      }

      // -- vsChrome arm --
      try {
        if (entry.pageErrors.length > 0) throw new Error(`page errors present: ${entry.pageErrors.join('; ')}`);
        entry.arms.vsChrome = computeVsChromeMetrics({
          PNG: modules.PNG,
          pixelmatch: modules.pixelmatch,
          candidatePath: irShot,
          goldenPath: domShot,
          domEvidence,
          dpr,
        });
      } catch (err) {
        results.blockers.push({ arm: 'vsChrome', dpr, error: String(err && err.message ? err.message : err) });
      }

      // -- irVsOld arm (cross-arm settle signature must match, docs/06 §2.1) --
      try {
        if (!irSettle.settled || !oldSettle.settled) {
          throw new Error(`unsettled frames (IR: ${irSettle.reason}; old: ${oldSettle.reason})`);
        }
        const sigMismatch = crossArmSignatureMismatch(irSettle, oldSettle);
        if (sigMismatch) throw new Error(sigMismatch);
        entry.arms.irVsOld = computeIrVsOldMetrics({ PNG: modules.PNG, irPath: irShot, oldPath: oldShot });
      } catch (err) {
        results.blockers.push({ arm: 'irVsOld', dpr, error: String(err && err.message ? err.message : err) });
      }

      results.perDpr[String(dpr)] = entry;
      console.log(`  -> domBoxes=${entry.arms.dom.boxes} compared=${entry.arms.box?.compared ?? 'n/a'} glyphExcluded=${entry.arms.box?.glyphExcluded ?? 'n/a'} settleIR=${irSettle.settled} settleOld=${oldSettle.settled}`);
    }
  } catch (err) {
    results.fatalError = err && err.stack ? err.stack : String(err);
    console.error('[fatal]', results.fatalError);
  } finally {
    try { if (browser) await browser.close(); } catch (err) { console.error('[cleanup] browser.close error', err); }
    const deadline = Date.now() + 10000;
    while (chromeCountBefore !== null && Date.now() < deadline) {
      const nowCount = countChromeProcesses();
      if (nowCount === null || nowCount <= chromeCountBefore) break;
      await sleep(400);
    }
    const chromeCountAfterClose = countChromeProcesses();
    try { if (serverHandle) await serverHandle.close(); } catch {}
    let slotRelease = { released: false };
    if (lockInfo) {
      try { slotRelease = releaseSlotLock(lockInfo); } catch (err) { slotRelease = { released: false, error: String(err) }; }
    }
    results.cleanup = {
      chromeCountBefore,
      chromeCountAfterClose,
      browserClosed: browser ? !browser.isConnected() : true,
      slotRelease,
      chromeLockExistsAfterRun: fs.existsSync(path.join(mainRoot, '.team', 'chrome.lock')),
    };
  }

  // Environment manifest (measured this run; formal-clean required for assembly).
  // os/arch/headless/dprs/renderScale are derived from the live run, never
  // hardcoded: renderScale = mountIR canvas backing width / CSS viewport width.
  const rawEnv = rawEnvPages[0] || null;
  const chromeVersion = results.browserVersion || null;
  const capturedDprs = [];
  const dprReadbacks = {};
  for (const d of [1, 2]) {
    const e = results.perDpr[String(d)];
    if (!e) continue;
    capturedDprs.push(d);
    const backing = e.arms.ownRust?.backingStore;
    const renderScale = backing && backing.width > 0 ? backing.width / VIEWPORT.width : null;
    dprReadbacks[d] = {
      devicePixelRatio: e.arms.dom?.dprNow ?? d,
      renderScale,
      backingStore: backing || null,
    };
  }
  const environment = rawEnv && chromeVersion ? buildEnvironmentManifest({
    rawEnv,
    chromeVersion,
    dprReadbacks,
    capturedDprs,
    headless: true,
    fontEvidence: ownRustAssets.ownRust ? {
      fontKey: 'm264-own-rust-fontshaper-font',
      path: ownRustAssets.ownRust.font ? ownRustAssets.ownRust.font.path : null,
      bytes: ownRustAssets.ownRust.font ? ownRustAssets.ownRust.font.bytes : null,
      sha256: ownRustAssets.ownRust.font ? ownRustAssets.ownRust.font.sha256 : null,
      textProviderPlan: ownRustAssets.ownRust.textProviderPlan,
    } : null,
  }) : null;
  results.environmentManifest = environment;
  results.rawEnvironment = rawEnv;
  const envCheck = environment ? validateM1FormalEnvManifest(environment) : null;
  results.environmentCheck = envCheck ? { ok: envCheck.ok, errors: envCheck.errors, derived: envCheck.derived } : { ok: false, errors: [{ code: 'missing-environment', message: 'no environment captured' }] };
  if (!envCheck || !envCheck.ok) {
    results.blockers.push({
      arm: 'environment',
      error: `environment not formal-clean: ${envCheck ? envCheck.errors.map((e) => `${e.code}@${e.path}: ${e.message}`).join('; ') : 'missing'}`,
    });
    console.error('[env] BLOCKER environment not formal-clean (see results JSON)');
  }

  // Assemble adapter input + normalize (fail-closed; blockers recorded, never fabricated).
  if (environment && envCheck && envCheck.ok && !results.fatalError) {
    const perDprForAssembly = {};
    for (const d of [1, 2]) {
      const e = results.perDpr[String(d)];
      if (!e) continue;
      perDprForAssembly[d] = {};
      if (e.arms.box && e.boxPairing && e.boxPairing.errors.length === 0 && e.textCheck) {
        perDprForAssembly[d].box = {
          maxBoxDelta: e.boxPairing.maxBoxDelta,
          rectDiffCount: e.boxPairing.rectDiffCount,
          onlyReference: e.boxPairing.onlyReference,
          onlyAdapted: e.boxPairing.onlyAdapted,
          compared: e.boxPairing.compared,
          glyphExcluded: e.boxPairing.glyphExcluded,
          textMismatches: e.textCheck.textMismatches,
        };
      }
      if (e.arms.vsChrome && e.arms.vsChrome.ink !== null && e.arms.vsChrome.inkMass !== null && e.textCheck) {
        perDprForAssembly[d].vsChrome = {
          paint: e.arms.vsChrome.paint,
          blob: e.arms.vsChrome.blob,
          ink: e.arms.vsChrome.ink,
          inkMass: e.arms.vsChrome.inkMass,
          textRectsCount: e.arms.vsChrome.textRectsCount,
          evaluatedInkMassBands: e.arms.vsChrome.evaluatedInkMassBands,
          textMismatches: e.textCheck.textMismatches,
        };
      }
      if (e.arms.irVsOld) {
        perDprForAssembly[d].irVsOld = {
          deltaGt4: e.arms.irVsOld.deltaGt4,
          maxDelta: e.arms.irVsOld.maxDelta,
          diffPixels: e.arms.irVsOld.diffPixels,
        };
      }
    }
    try {
      const input = assembleVisualEvidence({ environment, perDpr: perDprForAssembly });
      results.assembledInput = input;
      const normalized = normalizeVisualEvidence(input);
      results.adapter = {
        ok: normalized.ok,
        schemaVersion: normalized.schemaVersion,
        kind: normalized.kind,
        measurements: normalized.measurements,
        verdicts: normalized.verdicts,
        errors: normalized.errors,
        warnings: normalized.warnings,
      };
      if (!normalized.ok) {
        results.blockers.push({ arm: 'adapter', error: `normalizeVisualEvidence rejected: ${normalized.errors.map((e) => `${e.code}@${e.path}`).join(', ')}` });
      }
    } catch (err) {
      results.blockers.push({ arm: 'assembly', error: String(err && err.message ? err.message : err) });
    }
  } else if (!results.fatalError) {
    results.blockers.push({ arm: 'assembly', error: 'environment not formal-clean; adapter input not assembled (fail-closed)' });
  }

  const allArmsCaptured = [1, 2].every((d) => {
    const e = results.perDpr[String(d)];
    return e && e.arms.box && e.arms.vsChrome && e.arms.irVsOld;
  });
  results.allArmsCaptured = allArmsCaptured;
  results.adapterOk = Boolean(results.adapter && results.adapter.ok);

  fs.writeFileSync(path.join(outDir, 'm264-visual-evidence-results.json'), `${JSON.stringify(results, null, 2)}\n`, 'utf8');
  if (results.assembledInput) {
    fs.writeFileSync(path.join(outDir, 'm264-visual-evidence-input.json'), `${JSON.stringify(results.assembledInput, null, 2)}\n`, 'utf8');
  }
  const md = [
    '# M264 M1 visual evidence browser capture (reference window)',
    '',
    `- generatedAt: ${results.generatedAt}`,
    `- windowValid: false (non-exclusive reference window; chrome.lock never held)`,
    `- Chrome: ${results.browserVersion || 'unknown'}; slot: ${results.slot ? results.slot.lockName : 'none'}`,
    `- slotRelease: ${JSON.stringify(results.cleanup.slotRelease)}`,
    `- chromeCountBefore/AfterClose: ${results.cleanup.chromeCountBefore}/${results.cleanup.chromeCountAfterClose}`,
    `- fatalError: ${results.fatalError ? 'yes (see JSON)' : 'no'}`,
    `- allArmsCaptured: ${allArmsCaptured}; adapterOk: ${results.adapterOk}`,
    `- goldenKind: dom-mirror (runner-authored DOM mirror rendered by the local Chrome DOM engine this run; same-browser synthetic reference, NOT the official golden corpus of docs/06 §2.1/§2.4 — the formal gate still requires an official golden on the same game source; goldenProvenance in adapter input is the literal 'official-chrome' the adapter checks)`,
    `- dom-mirror text geometry (M297): per-character absolute spans at preset slot geometry (computeTextSlotGeometry quadW/stepX/baseX/startY, Consolas bold atlas font) with in-page baseline calibration`,
    `- clipped text boxes (R1 P2-1): text boxes fully clipped by overflow:hidden ancestors (#stage / cardTile scissor) paint no glyphs in either image and are skipped from ink/inkMass/paint masking; per-DPR counts and ids in results JSON (arms.dom.clippedTextBoxes, arms.vsChrome.clippedTextBoxes). The M297 first-pass ink 4.0/3.0 worst samples were such clipped empty rects; the painted-text residual measured on review was <=0.68 (DPR1) / <=1.41 (DPR2)`,
    `- text content cross-check: DOM textBoxes[].text vs mountIR getLogicalSlotValues text slots compared per node->slot mapping (compareTextContents); counts are measured, never hardcoded`,
    `- environment derivation: os/arch from process.platform/os.arch(), dprs = actually captured DPRs, renderScale = mountIR canvas backing width / viewport width (see results JSON environmentManifest.dprReadbacks)`,
    '',
    '## Per-DPR arms',
    '',
    ...[1, 2].map((d) => {
      const e = results.perDpr[String(d)];
      if (!e) return `- DPR${d}: missing`;
      const b = e.arms.box;
      const v = e.arms.vsChrome;
      const ir = e.arms.irVsOld;
      return `- DPR${d}: box=${b ? `maxDelta=${b.maxBoxDelta} rectDiff=${b.rectDiffCount} onlyRef=${b.onlyReference} onlyAdapt=${b.onlyAdapted} compared=${b.compared} glyphExcluded=${b.glyphExcluded} textRefExcluded=${b.textReferenceExcluded ?? 'n/a'} textMis=${b.textMismatches} textCompared=${b.textCompared ?? 'n/a'}` : 'BLOCKED'}; vsChrome=${v ? `paint=${v.paint} blob=${v.blob} ink=${v.ink} inkMass=${v.inkMass} textRects=${v.textRectsCount} bands=${v.evaluatedInkMassBands} textRectFallback=${v.textRectFallbackCount ?? 'n/a'} clippedTextBoxes=${v.clippedTextBoxCount ?? 'n/a'}` : 'BLOCKED'}; irVsOld=${ir ? `deltaGt4=${ir.deltaGt4} maxDelta=${ir.maxDelta} diffPixels=${ir.diffPixels}` : 'BLOCKED'}`;
    }),
    '',
    '## Blockers',
    '',
    ...(results.blockers.length ? results.blockers.map((b) => `- ${b.arm}${b.dpr ? ` DPR${b.dpr}` : ''}: ${b.error}`) : ['- none']),
    '',
    '## Adapter verdicts',
    '',
    results.adapter ? `- ok=${results.adapter.ok}` : '- not assembled (see blockers)',
    ...(results.adapter?.verdicts ? [
      `- box.pass=${results.adapter.verdicts.box.pass} failing=${results.adapter.verdicts.box.failingMetrics.join(',') || 'none'}`,
      `- vsChrome.pass=${results.adapter.verdicts.vsChrome.pass} failing=${results.adapter.verdicts.vsChrome.failingMetrics.join(',') || 'none'}`,
      `- irVsOld.pass=${results.adapter.verdicts.irVsOld.pass} failing=${results.adapter.verdicts.irVsOld.failingMetrics.join(',') || 'none'}`,
    ] : []),
    '',
    'Exit code semantics: 0 only when all arms captured AND adapter accepts; metric over-limit (verdict pass=false) is reported verbatim and is not a capture failure.',
    '',
  ];
  fs.writeFileSync(path.join(outDir, 'M264-VISUAL-EVIDENCE-CAPTURE.md'), md.join('\n'), 'utf8');
  console.log(`[out] wrote ${path.join(outDir, 'm264-visual-evidence-results.json')} (allArms=${allArmsCaptured} adapterOk=${results.adapterOk} blockers=${results.blockers.length})`);

  if (results.fatalError) return 1;
  if (!allArmsCaptured || !results.adapterOk) return 1;
  return 0;
}

const HELP_TEXT = [
  'Usage: node tools/m1/visual-evidence-capture.mjs [options]',
  '  --out-dir <dir>              Output dir (default audit/out/m264-visual-evidence; refuses reports/ unless --allow-reports-write)',
  '  --chrome <path>              Chrome executable (default $CHROME or standard install paths)',
  '  --font <path>                Explicit OS font for own-rust FontShaper (default auto-resolve: AUDIT_TEST_FONT / C:/Windows/Fonts/arial.ttf ...)',
  '  --lock-poll-ms <n>           Slot wait poll interval (default 5000)',
  '  --lock-max-wait-ms <n>       Slot max wait (default 900000)',
  '  --allow-reports-write        Explicitly allow writing under reports/ (committed evidence)',
  '  --help / -h                  Print usage and exit (no slot, no browser)',
].join('\n');

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP_TEXT);
  } else {
    try {
      const args = parseCaptureArgs(argv);
      process.exitCode = await runCapture(args);
    } catch (err) {
      console.error('[fatal-cli]', err && err.stack ? err.stack : String(err));
      process.exitCode = 1;
    }
  }
}
