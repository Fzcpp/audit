// Mapping from the M21 scene-spec slots (read-only import from ../batch/scene-spec.mjs) to:
//  1) real DOM leaf selectors in fixture.html (for getBoundingClientRect box oracle), and
//  2) oldPipeline draw descriptors consumed by real baseline createRectRenderer().draw / setClip.
// Geometry, colors, radii, gradients and clip chains are derived from scene-spec so IR and old
// arms draw the exact same 32 items.

import {
  buildSceneModel,
  buildSlotInstance,
  BASE_STATE,
  SCENE_BACKGROUND_BYTES,
  rgbaFromHex,
} from '../batch/scene-spec.mjs';
import {
  V_OFFSETS,
  PRIM_MODE,
  normalizeRect,
} from '../batch/instance-layout.mjs';
import { decodeGradientRow } from '../batch/param-table.mjs';

export const SLOT_DOM_SELECTOR = Object.freeze({
  'panel.bg': '.panel .bg',
  'panel.border': '.panel .border',
  'panel.title': '.panel .title',
  'panel.accent': '.panel .accent',
  'card0.halo': '.card[data-card="0"] .halo',
  'card0.bg': '.card[data-card="0"] .bg',
  'card0.border': '.card[data-card="0"] .border',
  'card0.indicator': '.card[data-card="0"] .indicator',
  'card1.halo': '.card[data-card="1"] .halo',
  'card1.bg': '.card[data-card="1"] .bg',
  'card1.border': '.card[data-card="1"] .border',
  'card1.indicator': '.card[data-card="1"] .indicator',
  'card2.halo': '.card[data-card="2"] .halo',
  'card2.bg': '.card[data-card="2"] .bg',
  'card2.border': '.card[data-card="2"] .border',
  'card2.indicator': '.card[data-card="2"] .indicator',
  'pillA.bg': '.pill-a .bg',
  'pillA.border': '.pill-a .border',
  'pillA.dot': '.pill-a .dot',
  'pillB.bg': '.pill-b .bg',
  'pillB.border': '.pill-b .border',
  'pillB.bar': '.pill-b .bar',
  'progress.track': '.progress .bg',
  'progress.border': '.progress .border',
  'progress.fill': '#progress-fill',
  'clip.outer.bg': '.clip-outer',
  'clip.inner.bg': '.clip-inner',
  'clip.outer.bar': '.clip-outer > .bar',
  'clip.outer.band': '.clip-outer > .band',
  'clip.inner.swipe': '.clip-inner .swipe',
  'clip.inner.bottom': '.clip-inner .bottom',
  'clip.inner.circle': '.clip-inner .circle',
});

const IDENTITY_TRANSFORM = Object.freeze({ matrix: Object.freeze([1, 0, 0, 1, 0, 0]), origin: Object.freeze([0, 0]) });

function rgbCss(color) {
  const to255 = (v) => Math.round(v * 255);
  if (color[3] === 1) return `rgb(${to255(color[0])}, ${to255(color[1])}, ${to255(color[2])})`;
  return `rgba(${to255(color[0])}, ${to255(color[1])}, ${to255(color[2])}, ${color[3]})`;
}

function instanceToRectXYWH(inst) {
  const x0 = inst[V_OFFSETS.RECT / 4];
  const y0 = inst[V_OFFSETS.RECT / 4 + 1];
  const x1 = inst[V_OFFSETS.RECT / 4 + 2];
  const y1 = inst[V_OFFSETS.RECT / 4 + 3];
  return [x0, y0, x1 - x0, y1 - y0];
}

function instanceToRadiiCss(inst) {
  const b = V_OFFSETS.R01 / 4;
  const r01 = [inst[b], inst[b + 1], inst[b + 2], inst[b + 3]];
  const b2 = V_OFFSETS.R23 / 4;
  const r23 = [inst[b2], inst[b2 + 1], inst[b2 + 2], inst[b2 + 3]];
  const uniform = r01.every((v) => v === r01[0]) && r23.every((v) => v === r01[0]);
  if (uniform) return `${r01[0]}px`;
  const pairs = [[r01[0], r01[1]], [r01[2], r01[3]], [r23[0], r23[1]], [r23[2], r23[3]]];
  const fmt = ([rx, ry]) => (rx === ry ? `${rx}px` : `${rx}px ${ry}px`);
  return pairs.map(fmt).join(' ');
}

function gradientDefCss(model, paramRow) {
  const def = model.gradients[paramRow];
  const stops = def.spec.stops.map((s) => {
    const r = Math.round(s.color[0] * 255);
    const g = Math.round(s.color[1] * 255);
    const b = Math.round(s.color[2] * 255);
    const hex = '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
    const pct = (s.pos / def.spec.len) * 100;
    return `${hex} ${pct}%`;
  }).join(', ');
  return `linear-gradient(${def.angleDeg}deg, ${stops})`;
}

export function clipEntriesForKey(model, clipKey) {
  const names = model.clipChains[clipKey] || [];
  return names.map((name) => {
    const shape = model.clipShapes[name];
    const r = shape.radii;
    return {
      rect: Array.from(shape.rect),
      style: { borderRadius: typeof r === 'number' ? `${r}px` : String(r) },
    };
  });
}

export function buildOldPipelinePlan(state = BASE_STATE, options = {}) {
  const model = buildSceneModel();
  void options;
  // Exact DOM paint order of the 32 leaf boxes in fixture.html:
  // panel (4) -> cards 0/1/2 (12) -> pillA (3) -> pillB (3) -> progress (3)
  // -> clip-outer bg (1) -> clip-inner bg (1) -> swipe/bottom/circle (3) -> outer bar/band (2).
  const domOrderNames = [
    'panel.bg', 'panel.border', 'panel.title', 'panel.accent',
    'card0.halo', 'card0.bg', 'card0.border', 'card0.indicator',
    'card1.halo', 'card1.bg', 'card1.border', 'card1.indicator',
    'card2.halo', 'card2.bg', 'card2.border', 'card2.indicator',
    'pillA.bg', 'pillA.border', 'pillA.dot',
    'pillB.bg', 'pillB.border', 'pillB.bar',
    'progress.track', 'progress.border', 'progress.fill',
    'clip.outer.bg', 'clip.inner.bg',
    'clip.inner.swipe', 'clip.inner.bottom', 'clip.inner.circle',
    'clip.outer.bar', 'clip.outer.band',
  ];
  const byName = new Map(model.slots.map((slot) => [slot.name, slot]));
  const items = [];
  for (const name of domOrderNames) {
    const slot = byName.get(name);
    if (!slot) throw new Error(`scene slot missing: ${name}`);
    const inst = buildSlotInstance(slot, state);
    const primMode = Math.round(inst[V_OFFSETS.MAT_T_OPACITY_PRIM / 4 + 3]) % 256;
    const opacity = inst[V_OFFSETS.MAT_T_OPACITY_PRIM / 4 + 2];
    const rect = instanceToRectXYWH(inst);
    const cb = V_OFFSETS.COLOR / 4;
    const color = [inst[cb], inst[cb + 1], inst[cb + 2], inst[cb + 3]];
    const base = {
      id: slot.index,
      name: slot.name,
      domSelector: SLOT_DOM_SELECTOR[slot.name],
      clip: slot.clip,
      clipEntries: clipEntriesForKey(model, slot.clip),
      primMode,
      opacity,
      rect,
      color,
      instanceFrameRect: Array.from(inst.subarray(V_OFFSETS.RECT / 4, V_OFFSETS.RECT / 4 + 4)),
    };
    if (primMode === PRIM_MODE.FILL) {
      // Recover unsnapped logical CSS rect for baseline fill()/renderer.draw: baseline fill snaps
      // internally, so passing snapped x/y/w/h is equivalent for integer-aligned rects. Use slot
      // source rect via stored build info when available: instanceFrameRect already snapped.
      items.push({
        ...base,
        style: {
          backgroundColor: rgbCss(color),
          borderRadius: instanceToRadiiCss(inst),
          opacity: '1',
        },
        drawKind: 'fill',
      });
    } else if (primMode === PRIM_MODE.RING) {
      const ib = V_OFFSETS.INSETS / 4;
      const left = inst[ib];
      const top = inst[ib + 1];
      const right = inst[ib + 2];
      const bottom = inst[ib + 3];
      items.push({
        ...base,
        style: {
          backgroundColor: 'rgba(0, 0, 0, 0)',
          borderRadius: instanceToRadiiCss(inst),
          borderTopWidth: `${top}px`,
          borderRightWidth: `${right}px`,
          borderBottomWidth: `${bottom}px`,
          borderLeftWidth: `${left}px`,
          borderTopStyle: 'solid',
          borderRightStyle: 'solid',
          borderBottomStyle: 'solid',
          borderLeftStyle: 'solid',
          borderTopColor: rgbCss(color),
          borderRightColor: rgbCss(color),
          borderBottomColor: rgbCss(color),
          borderLeftColor: rgbCss(color),
          opacity: '1',
        },
        drawKind: 'border',
      });
    } else if (primMode === PRIM_MODE.GRADIENT) {
      const paramRow = Math.round(inst[V_OFFSETS.HOLE_COV_PARAM / 4 + 3]);
      items.push({
        ...base,
        paramRow,
        style: {
          backgroundColor: 'rgba(0, 0, 0, 0)',
          backgroundImage: gradientDefCss(model, paramRow),
          borderRadius: instanceToRadiiCss(inst),
          opacity: '1',
        },
        drawKind: 'gradient',
      });
    } else {
      throw new Error(`unsupported primMode ${primMode} for ${name}`);
    }
  }
  return {
    width: model.width,
    height: model.height,
    background: SCENE_BACKGROUND_BYTES.map((v) => v / 255),
    backgroundBytes: Array.from(SCENE_BACKGROUND_BYTES),
    items,
  };
}

export function buildIrInstanceBoxes(modelSlots, packedF32, orderSlots, options = {}) {
  const perturbSlotName = options.perturbSlotName || null;
  const perturbDx = options.perturbDx || 0;
  const out = [];
  for (let pack = 0; pack < orderSlots.length; pack += 1) {
    const slotIndex = orderSlots[pack];
    const slot = modelSlots[slotIndex];
    const base = pack * (208 / 4) + V_OFFSETS.RECT / 4;
    let x0 = packedF32[base];
    const y0 = packedF32[base + 1];
    let x1 = packedF32[base + 2];
    const y1 = packedF32[base + 3];
    if (perturbSlotName && slot.name === perturbSlotName) {
      x0 += perturbDx;
      x1 += perturbDx;
    }
    out.push({
      id: slot.name,
      slotIndex,
      packIndex: pack,
      x: x0,
      y: y0,
      width: x1 - x0,
      height: y1 - y0,
    });
  }
  out.sort((a, b) => a.slotIndex - b.slotIndex);
  return out.map(({ id, x, y, width, height }) => ({ id, x, y, width, height }));
}

export { normalizeRect, rgbaFromHex };
