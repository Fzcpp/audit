// Scene definition shared by the WebGL2 prototype (index.html + app.mjs).
// The DOM/CSS reference fixture.html + fixture.css mirrors the same 390x844 geometry
// and colors; every coordinate is an integer CSS pixel.

import { packFillInstance, packRingInstance, packGradientInstance, PRIM_MODE } from './instance-layout.mjs';
import { buildGradientSpec } from './param-table.mjs';

export const SCENE_WIDTH = 390;
export const SCENE_HEIGHT = 844;
export const SCENE_BACKGROUND_BYTES = Object.freeze([15, 20, 32]);
export const SCENE_BACKGROUND = Object.freeze([
  SCENE_BACKGROUND_BYTES[0] / 255,
  SCENE_BACKGROUND_BYTES[1] / 255,
  SCENE_BACKGROUND_BYTES[2] / 255,
  1,
]);

export const BASE_STATE = Object.freeze({ selectedCard: 1, progress: 0.62 });
export const UPDATED_STATE = Object.freeze({ selectedCard: 2, progress: 0.78 });

export function stateForName(name) {
  return name === 'updated' ? { ...UPDATED_STATE } : { ...BASE_STATE };
}

export function statesEqual(a, b) {
  return Boolean(a && b) && a.selectedCard === b.selectedCard && a.progress === b.progress;
}

export function rgbaFromHex(hex, alpha = 1) {
  if (typeof alpha !== 'number' || !Number.isFinite(alpha)) throw new RangeError(`rgbaFromHex: alpha must be finite, got ${alpha}`);
  const value = String(hex).replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(value)) throw new Error(`rgbaFromHex: expected #rrggbb, got ${hex}`);
  const r = Number.parseInt(value.slice(0, 2), 16) / 255;
  const g = Number.parseInt(value.slice(2, 4), 16) / 255;
  const b = Number.parseInt(value.slice(4, 6), 16) / 255;
  return [r, g, b, alpha];
}

function cssRgba(r, g, b, a) {
  return [r / 255, g / 255, b / 255, a];
}

const CARD_DEFS = Object.freeze([
  { id: 0, key: 'common', x: 16, gradient: 'card-common-bg', border: '#66788f' },
  { id: 1, key: 'rare', x: 141, gradient: 'card-rare-bg', border: '#5f8fe8' },
  { id: 2, key: 'epic', x: 266, gradient: 'card-epic-bg', border: '#b06ef0' },
]);
const CARD_Y = 150;
const CARD_W = 108;
const CARD_H = 148;
const CARD_RADIUS = 14;
const CARD_BORDER = 2;
const CARD_HALO = 3;
const CARD_INDICATOR = Object.freeze({ dx: 34, y: CARD_Y + 130, w: 40, h: 6, r: 3 });

const SELECTED_BORDER_COLOR = Object.freeze(rgbaFromHex('#a9c8ff'));
const BASE_INDICATOR_RGB = Object.freeze([169 / 255, 200 / 255, 1]);
const HALO_RGB = Object.freeze([127 / 255, 176 / 255, 1]);
const HALO_ALPHA = 0.55;

export const PROGRESS_GEOMETRY = Object.freeze({
  track: [16, 372, 358, 18],
  trackRadius: 9,
  border: 2,
  innerX: 18,
  innerY: 374,
  innerHeight: 14,
  innerRadius: 7,
  maxWidth: 354,
  color: '#4fd1c5',
});

const GRADIENT_DEFS = Object.freeze([
  { name: 'panel-bg', angleDeg: 180, box: [358, 112], stops: [{ pos: 0, hex: '#2a3654' }, { pos: 0.55, hex: '#232d47' }, { pos: 1, hex: '#1a2135' }] },
  { name: 'card-common-bg', angleDeg: 180, box: [CARD_W, CARD_H], stops: [{ pos: 0, hex: '#3c4d69' }, { pos: 0.5, hex: '#31405a' }, { pos: 1, hex: '#263248' }] },
  { name: 'card-rare-bg', angleDeg: 180, box: [CARD_W, CARD_H], stops: [{ pos: 0, hex: '#31508f' }, { pos: 0.5, hex: '#28407a' }, { pos: 1, hex: '#1d2c5c' }] },
  { name: 'card-epic-bg', angleDeg: 180, box: [CARD_W, CARD_H], stops: [{ pos: 0, hex: '#6a2f93' }, { pos: 0.35, hex: '#57257e' }, { pos: 0.7, hex: '#3a1a63' }, { pos: 1, hex: '#2a1046' }] },
  { name: 'pill-b-bg', angleDeg: 90, box: [96, 34], stops: [{ pos: 0, hex: '#f0a13a' }, { pos: 1, hex: '#e0564b' }] },
  { name: 'clip-outer-bg', angleDeg: 180, box: [190, 170], stops: [{ pos: 0, hex: '#1e2a46' }, { pos: 1, hex: '#141c2e' }] },
  { name: 'outer-band-bottom-bg', angleDeg: 180, box: [150, 64], stops: [{ pos: 0, hex: '#f0a13a' }, { pos: 1, hex: '#e0564b' }] },
  { name: 'inner-swipe-bg', angleDeg: 90, box: [110, 40], stops: [{ pos: 0, hex: '#59e0a8' }, { pos: 1, hex: '#35b8d8' }] },
]);

export const CLIP_SHAPES = Object.freeze({
  outer: Object.freeze({ rect: Object.freeze([16, 410, 190, 170]), radii: 22, isRadiusShape: true }),
  inner: Object.freeze({ rect: Object.freeze([124, 440, 118, 86]), radii: 16, isRadiusShape: true }),
});

export const CLIP_CHAINS = Object.freeze({
  none: Object.freeze([]),
  outer: Object.freeze(['outer']),
  inner: Object.freeze(['outer', 'inner']),
});

export function progressWidthFor(progress) {
  if (typeof progress !== 'number' || !Number.isFinite(progress) || progress < 0 || progress > 1) {
    throw new RangeError(`progressWidthFor: progress must be finite in [0, 1], got ${progress}`);
  }
  return Math.round(PROGRESS_GEOMETRY.maxWidth * progress);
}

export function buildSceneModel() {
  const gradients = GRADIENT_DEFS.map((def, index) => ({
    name: def.name,
    index,
    angleDeg: def.angleDeg,
    box: def.box.slice(),
    spec: buildGradientSpec({
      angleDeg: def.angleDeg,
      box: def.box,
      stops: def.stops.map((stop) => ({ color: rgbaFromHex(stop.hex), pos: stop.pos })),
    }),
  }));
  const gradientIndexByName = new Map(gradients.map((g) => [g.name, g.index]));

  const slots = [];
  const updateKeys = { selectedCard: [], progress: [] };

  const addStatic = (name, clip, instance) => {
    const slot = { index: slots.length, name, clip, updateKeys: Object.freeze([]), instance, build: null };
    slots.push(slot);
    return slot;
  };

  const addDynamic = (name, clip, keys, build) => {
    const slot = { index: slots.length, name, clip, updateKeys: Object.freeze(keys), instance: null, build };
    slots.push(slot);
    for (const key of keys) {
      if (!updateKeys[key]) throw new Error(`unknown update key ${key}`);
      updateKeys[key].push(slot.index);
    }
    return slot;
  };

  const addFill = (name, clip, rect, radii, colorHex, opacity = 1) => addStatic(
    name,
    clip,
    packFillInstance({ rect, radii, color: rgbaFromHex(colorHex), opacity }),
  );

  const addRing = (name, clip, rect, radii, colorHex, insets) => addStatic(
    name,
    clip,
    packRingInstance({ rect, radii, color: rgbaFromHex(colorHex), insets }),
  );

  const addGradient = (name, clip, rect, radii, gradientName) => {
    const paramRow = gradientIndexByName.get(gradientName);
    if (paramRow === undefined) throw new Error(`unknown gradient ${gradientName}`);
    return addStatic(name, clip, packGradientInstance({ rect, radii, paramRow }));
  };

  // --- clipSetId 0 group (unclipped) ---
  addGradient('panel.bg', 'none', [16, 16, 358, 112], 18, 'panel-bg');
  addRing('panel.border', 'none', [16, 16, 358, 112], 18, '#3d4d75', 2);
  addFill('panel.title', 'none', [32, 34, 150, 14], 7, '#93a7d6');
  addFill('panel.accent', 'none', [32, 62, 86, 26], 13, '#5c78b8');

  for (const card of CARD_DEFS) {
    const x = card.x;
    addDynamic(`card${card.id}.halo`, 'none', ['selectedCard'], (state) => {
      const selected = state.selectedCard === card.id;
      return packRingInstance({
        rect: [x - CARD_HALO, CARD_Y - CARD_HALO, CARD_W + CARD_HALO * 2, CARD_H + CARD_HALO * 2],
        radii: CARD_RADIUS + CARD_HALO,
        insets: CARD_HALO,
        color: [HALO_RGB[0], HALO_RGB[1], HALO_RGB[2], selected ? HALO_ALPHA : 0],
      });
    });
    addGradient(`card${card.id}.bg`, 'none', [x, CARD_Y, CARD_W, CARD_H], CARD_RADIUS, card.gradient);
    const baseBorder = rgbaFromHex(card.border);
    addDynamic(`card${card.id}.border`, 'none', ['selectedCard'], (state) => packRingInstance({
      rect: [x, CARD_Y, CARD_W, CARD_H],
      radii: CARD_RADIUS,
      insets: CARD_BORDER,
      color: state.selectedCard === card.id ? SELECTED_BORDER_COLOR : baseBorder,
    }));
    addDynamic(`card${card.id}.indicator`, 'none', ['selectedCard'], (state) => packFillInstance({
      rect: [x + CARD_INDICATOR.dx, CARD_INDICATOR.y, CARD_INDICATOR.w, CARD_INDICATOR.h],
      radii: CARD_INDICATOR.r,
      color: [BASE_INDICATOR_RGB[0], BASE_INDICATOR_RGB[1], BASE_INDICATOR_RGB[2], state.selectedCard === card.id ? 1 : 0],
    }));
  }

  addFill('pillA.bg', 'none', [16, 318, 142, 34], 17, '#1e2a44');
  addRing('pillA.border', 'none', [16, 318, 142, 34], 17, '#4d6ca3', 2);
  addFill('pillA.dot', 'none', [28, 329, 12, 12], 6, '#6fe3c4');
  addGradient('pillB.bg', 'none', [170, 318, 96, 34], 17, 'pill-b-bg');
  addRing('pillB.border', 'none', [170, 318, 96, 34], 17, '#ffd27a', 2);
  addFill('pillB.bar', 'none', [182, 331, 40, 8], 4, '#3a2216');

  addFill('progress.track', 'none', PROGRESS_GEOMETRY.track, PROGRESS_GEOMETRY.trackRadius, '#1b2438');
  addRing('progress.border', 'none', PROGRESS_GEOMETRY.track, PROGRESS_GEOMETRY.trackRadius, '#3a4a68', PROGRESS_GEOMETRY.border);
  addDynamic('progress.fill', 'none', ['progress'], (state) => packFillInstance({
    rect: [PROGRESS_GEOMETRY.innerX, PROGRESS_GEOMETRY.innerY, progressWidthFor(state.progress), PROGRESS_GEOMETRY.innerHeight],
    radii: PROGRESS_GEOMETRY.innerRadius,
    color: rgbaFromHex(PROGRESS_GEOMETRY.color),
  }));

  addGradient('clip.outer.bg', 'none', [16, 410, 190, 170], 22, 'clip-outer-bg');

  // --- outer clip group (clipSetId = chain [outer]) ---
  addFill('clip.inner.bg', 'outer', [124, 440, 118, 86], 16, '#223052');
  addFill('clip.outer.bar', 'outer', [170, 414, 64, 20], 10, '#6fe3c4');
  addGradient('clip.outer.band', 'outer', [30, 540, 150, 64], 12, 'outer-band-bottom-bg');

  // --- nested clip group (clipSetId = chain [outer, inner]) ---
  addGradient('clip.inner.swipe', 'inner', [150, 462, 110, 40], 10, 'inner-swipe-bg');
  addFill('clip.inner.bottom', 'inner', [132, 494, 72, 72], 12, '#b06ef0');
  addFill('clip.inner.circle', 'inner', [130, 446, 26, 26], 13, '#ffd27a');

  return {
    width: SCENE_WIDTH,
    height: SCENE_HEIGHT,
    background: SCENE_BACKGROUND,
    gradients,
    slots,
    updateKeys,
    clipShapes: CLIP_SHAPES,
    clipChains: CLIP_CHAINS,
    cards: CARD_DEFS,
    progressGeometry: PROGRESS_GEOMETRY,
    primModesUsed: [PRIM_MODE.FILL, PRIM_MODE.RING, PRIM_MODE.GRADIENT],
  };
}

export function buildSlotInstance(slot, state) {
  if (slot.build) return slot.build(state);
  return slot.instance;
}

// Stable clip-grouped order index array (none -> outer -> inner), preserving registration order
// inside each group. Clip groups are contiguous so equal-clipSetId runs merge into one draw.
export function computeOrderSlots(slots) {
  if (!Array.isArray(slots)) throw new TypeError('computeOrderSlots: slots must be an array');
  const rank = { none: 0, outer: 1, inner: 2 };
  return slots
    .map((slot, index) => {
      if (!slot || !Object.hasOwn(rank, slot.clip)) throw new RangeError(`computeOrderSlots: unknown clip ${slot && slot.clip} at index ${index}`);
      return { index, clip: slot.clip };
    })
    .sort((a, b) => (rank[a.clip] - rank[b.clip]) || (a.index - b.index))
    .map((entry) => entry.index);
}

export { cssRgba };
