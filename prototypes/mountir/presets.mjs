// Frozen M1 prototype component presets (simulated clash-royale-style deck of 22 cards +
// battle HUD shell with 5 hand cards and fixed-width numeric timer / elixir / crown slots).
// Pure data: no DOM, no game code, no typora boot.

export const PROTOTYPE_VIEWPORT = Object.freeze({ width: 390, height: 844 });
export const DECK_CARD_COUNT = 22;
export const DECK_VIEWPORT = Object.freeze({ x: 12, y: 92, width: 366, height: 520 });
export const CARD_WIDTH = 108;
export const CARD_HEIGHT = 138;
export const CARD_PITCH_X = 122;
export const CARD_PITCH_Y = 156;
export const DECK_COLUMNS = 3;
export const DECK_SCROLL_TRAVEL_PX = 120;

const elixirGradients = [
  { angleDeg: 180, stops: [{ color: [0.75, 0.32, 0.98, 1], pos: 0 }, { color: [0.45, 0.14, 0.78, 1], pos: 1 }] },
  { angleDeg: 180, stops: [{ color: [0.9, 0.45, 1, 1], pos: 0 }, { color: [0.55, 0.2, 0.85, 1], pos: 1 }] },
];

export function createBattleHudTemplate() {
  return {
    name: 'battleHud',
    templateId: 'mountir.cr.battle-hud',
    componentShapeKey: 'cr.battle-hud/v1',
    group: 'hud',
    nodes: [
      { id: 'shell', kind: 'gradient', box: [0, 0, 390, 84], radii: 0, group: 'hud', gradient: { angleDeg: 180, stops: [{ color: [0.11, 0.17, 0.31, 1], pos: 0 }, { color: [0.06, 0.1, 0.2, 1], pos: 1 }] } },
      { id: 'shellBorder', kind: 'ring', box: [0, 80, 390, 4], radii: 0, insets: 4, color: [0.3, 0.5, 0.85, 1], group: 'hud' },
      { id: 'timerPill', kind: 'ring', box: [137, 12, 116, 42], radii: 12, insets: 2.5, color: [0.98, 0.82, 0.3, 1], group: 'hud' },
      { id: 'timerFill', kind: 'rect', box: [140, 15, 110, 36], radii: 10, color: [0.12, 0.17, 0.28, 1], group: 'hud' },
      {
        id: 'timerText',
        kind: 'text',
        box: [137, 12, 116, 42],
        text: '2:00',
        fontSize: 24,
        charAdvance: 15,
        maxChars: 4,
        align: 'center',
        textColor: [1, 0.93, 0.55, 1],
        group: 'hud',
        slot: { name: 'timer', type: 'text', fixedWidth: 116 },
      },
      { id: 'leftCrownPill', kind: 'rect', box: [16, 18, 62, 32], radii: 8, color: [0.14, 0.4, 0.78, 1], group: 'hud' },
      {
        id: 'leftCrownText',
        kind: 'text',
        box: [16, 18, 62, 32],
        text: '0',
        fontSize: 22,
        charAdvance: 13,
        maxChars: 2,
        align: 'center',
        textColor: [1, 1, 1, 1],
        group: 'hud',
        slot: { name: 'leftCrowns', type: 'text', fixedWidth: 62 },
      },
      { id: 'rightCrownPill', kind: 'rect', box: [312, 18, 62, 32], radii: 8, color: [0.78, 0.22, 0.28, 1], group: 'hud' },
      {
        id: 'rightCrownText',
        kind: 'text',
        box: [312, 18, 62, 32],
        text: '0',
        fontSize: 22,
        charAdvance: 13,
        maxChars: 2,
        align: 'center',
        textColor: [1, 1, 1, 1],
        group: 'hud',
        slot: { name: 'rightCrowns', type: 'text', fixedWidth: 62 },
      },
      { id: 'elixirBar', kind: 'progress', box: [24, 752, 290, 16], radii: 8, trackColor: [0.16, 0.08, 0.26, 1], fillColor: [0.72, 0.28, 0.98, 1], progress: 0.55, group: 'hud', slot: { name: 'elixirProgress', type: 'progress', initial: 0.55 } },
      { id: 'elixirBadge', kind: 'ring', box: [322, 740, 46, 40], radii: 20, insets: 3, color: [0.86, 0.48, 1, 1], group: 'hud' },
      {
        id: 'elixirNum',
        kind: 'text',
        box: [322, 740, 46, 40],
        text: '5',
        fontSize: 24,
        charAdvance: 14,
        maxChars: 2,
        align: 'center',
        textColor: [1, 1, 1, 1],
        group: 'hud',
        slot: { name: 'elixirValue', type: 'text', fixedWidth: 46 },
      },
    ],
  };
}

export function createHandCardTemplateWithSlots() {
  return {
    name: 'handCard',
    templateId: 'mountir.cr.hand-card',
    componentShapeKey: 'cr.hand-card/v1',
    group: 'hand',
    nodes: [
      { id: 'cardBg', kind: 'gradient', box: [0, 0, 64, 86], radii: 8, group: 'hand', gradient: { angleDeg: 180, stops: [{ color: [0.3, 0.48, 0.86, 1], pos: 0 }, { color: [0.13, 0.24, 0.52, 1], pos: 1 }] } },
      { id: 'art', kind: 'rect', box: [6, 8, 52, 44], radii: 5, color: [0.88, 0.64, 0.24, 1], group: 'hand' },
      { id: 'frame', kind: 'ring', box: [0, 0, 64, 86], radii: 8, insets: 2, color: [0.64, 0.8, 1, 1], group: 'hand' },
      { id: 'costBadge', kind: 'ring', box: [-5, -5, 24, 24], radii: 12, insets: 2, color: [0.88, 0.52, 1, 1], group: 'hand' },
      {
        id: 'costText',
        kind: 'text',
        box: [-5, -5, 24, 24],
        text: '3',
        fontSize: 18,
        charAdvance: 10,
        maxChars: 2,
        align: 'center',
        textColor: [1, 1, 1, 1],
        group: 'hand',
        slot: { name: 'cost', type: 'text', fixedWidth: 24 },
      },
      {
        id: 'levelText',
        kind: 'text',
        box: [4, 56, 56, 24],
        text: '11',
        fontSize: 16,
        charAdvance: 10,
        maxChars: 4,
        align: 'center',
        textColor: [1, 0.95, 0.72, 1],
        group: 'hand',
        slot: { name: 'level', type: 'text', fixedWidth: 56 },
      },
      {
        id: 'selectedRing',
        kind: 'ring',
        box: [-4, -4, 72, 94],
        radii: 11,
        insets: 3,
        color: [1, 0.85, 0.2, 1],
        opacity: 0,
        visibleOpacity: 1,
        group: 'hand',
        slot: { name: 'selected', type: 'visibility', initial: false },
      },
    ],
  };
}

export function createCardBackTemplate() {
  return {
    name: 'cardTile',
    templateId: 'mountir.cr.card-tile',
    componentShapeKey: 'cr.card-tile/v1',
    group: 'cardTile',
    scissorId: 1,
    scissorRect: [DECK_VIEWPORT.x, DECK_VIEWPORT.y, DECK_VIEWPORT.width, DECK_VIEWPORT.height],
    // 6 static vector sub-boxes + progress (2 instances) + level glyph instances + selected ring
    // = 7 logical vector nodes (8 VecInstances) + 4 fixed-position glyph slots.
    nodes: [
      { id: 'body', kind: 'gradient', box: [0, 0, CARD_WIDTH, CARD_HEIGHT], radii: 10, scissorId: 1, group: 'cardTile', gradient: { angleDeg: 135, stops: [{ color: [0.24, 0.38, 0.68, 1], pos: 0 }, { color: [0.1, 0.16, 0.32, 1], pos: 1 }] } },
      { id: 'artPanel', kind: 'rect', box: [8, 8, 92, 64], radii: 7, scissorId: 1, color: [0.26, 0.56, 0.9, 1], group: 'cardTile' },
      { id: 'portrait', kind: 'rect', box: [32, 16, 44, 48], radii: 12, scissorId: 1, color: [0.98, 0.82, 0.52, 1], group: 'cardTile' },
      { id: 'nameBar', kind: 'rect', box: [12, 79, 84, 10], radii: 4, scissorId: 1, color: [0.58, 0.68, 0.86, 1], group: 'cardTile' },
      { id: 'rarityBar', kind: 'progress', box: [12, 96, 84, 7], radii: 3.5, scissorId: 1, trackColor: [0.1, 0.14, 0.24, 1], fillColor: [0.35, 0.78, 1, 1], progress: 0.7, group: 'cardTile', slot: { name: 'progress', type: 'progress', initial: 0.7 } },
      {
        id: 'levelText',
        kind: 'text',
        box: [12, 108, 84, 24],
        text: '11',
        fontSize: 16,
        charAdvance: 10,
        maxChars: 4,
        align: 'center',
        scissorId: 1,
        textColor: [1, 0.95, 0.72, 1],
        group: 'cardTile',
        slot: { name: 'level', type: 'text', fixedWidth: 84 },
      },
      {
        id: 'selectedRing',
        kind: 'ring',
        box: [-3, -3, CARD_WIDTH + 6, CARD_HEIGHT + 6],
        radii: 12,
        insets: 3,
        scissorId: 1,
        color: [1, 0.84, 0.16, 1],
        opacity: 1,
        visibleOpacity: 1,
        group: 'cardTile',
        slot: { name: 'selected', type: 'visibility', initial: false },
      },
    ],
  };
}

export function createDeckShellTemplate() {
  return {
    name: 'deckShell',
    templateId: 'mountir.cr.deck-shell',
    componentShapeKey: 'cr.deck-shell/v1',
    group: 'shell',
    nodes: [
      { id: 'pageBg', kind: 'gradient', box: [0, 0, 390, 844], radii: 0, gradient: { angleDeg: 180, stops: [{ color: [0.07, 0.11, 0.21, 1], pos: 0 }, { color: [0.04, 0.07, 0.14, 1], pos: 1 }] } },
      { id: 'headerBg', kind: 'rect', box: [0, 0, 390, 86], radii: 0, color: [0.12, 0.2, 0.36, 1] },
      { id: 'titleBar', kind: 'rect', box: [18, 24, 168, 20], radii: 5, color: [0.92, 0.96, 1, 1] },
      { id: 'subtitleBar', kind: 'rect', box: [18, 52, 116, 10], radii: 4, color: [0.48, 0.62, 0.84, 1] },
      { id: 'deckTab', kind: 'ring', box: [236, 626, 112, 32], radii: 10, insets: 2.5, color: [0.38, 0.84, 1, 1] },
      {
        id: 'capacityText',
        kind: 'text',
        box: [236, 626, 112, 32],
        text: '8/8',
        fontSize: 20,
        charAdvance: 13,
        maxChars: 4,
        align: 'center',
        textColor: [0.88, 0.97, 1, 1],
        slot: { name: 'capacity', type: 'text', fixedWidth: 92 },
      },
      { id: 'scrollViewportFrame', kind: 'ring', box: [DECK_VIEWPORT.x, DECK_VIEWPORT.y, DECK_VIEWPORT.width, DECK_VIEWPORT.height], radii: 12, insets: 2, color: [0.24, 0.4, 0.68, 1] },
      {
        id: 'avgElixirText',
        kind: 'text',
        box: [18, 626, 180, 32],
        text: '3.6',
        fontSize: 20,
        charAdvance: 12,
        maxChars: 5,
        align: 'left',
        textColor: [0.95, 0.86, 1, 1],
        slot: { name: 'avgElixir', type: 'text', fixedWidth: 180 },
      },
      { id: 'battleBtn', kind: 'gradient', box: [92, 748, 206, 58], radii: 16, gradient: { angleDeg: 90, stops: [{ color: [0.98, 0.72, 0.18, 1], pos: 0 }, { color: [0.86, 0.44, 0.1, 1], pos: 1 }] } },
      { id: 'battleLabel', kind: 'rect', box: [142, 770, 106, 14], radii: 5, color: [0.25, 0.14, 0.04, 1] },
    ],
  };
}

export function createDeckBundle() {
  return {
    bundleId: 'm1-deck-22-cards-bundle',
    templates: [createDeckShellTemplate(), createCardBackTemplate()],
  };
}

export function createHudBundle() {
  return {
    bundleId: 'm1-hud-l1-bundle',
    templates: [createBattleHudTemplate(), createHandCardTemplateWithSlots()],
  };
}

export function createFullSceneBundle() {
  return {
    bundleId: 'm1-mountir-e2e-bundle',
    templates: [createDeckShellTemplate(), createCardBackTemplate(), createBattleHudTemplate(), createHandCardTemplateWithSlots()],
  };
}

export function buildDeckShellInstances() {
  return [{ template: 'deckShell', key: 'shell', x: 0, y: 0, group: 'shell' }];
}

export function buildDeckCardInstances({ count = DECK_CARD_COUNT, originY = DECK_VIEWPORT.y, selectedIndex = 2, scrollY = 0 } = {}) {
  const list = [];
  for (let i = 0; i < count; i += 1) {
    const col = i % DECK_COLUMNS;
    const row = Math.floor(i / DECK_COLUMNS);
    const level = String(10 + (i % 5));
    const prog = 0.35 + ((i * 13) % 60) / 100;
    list.push({
      template: 'cardTile',
      key: `card-${i}`,
      x: 20 + col * CARD_PITCH_X,
      y: originY + row * CARD_PITCH_Y - scrollY,
      offsetX: 0,
      offsetY: 0,
      group: 'deckCards',
      slots: { level, progress: Math.round(prog * 100) / 100, selected: i === selectedIndex },
    });
  }
  return list;
}

export function buildHudInstances({ handCount = 5, includeElixirProgress = true } = {}) {
  const list = [{ template: 'battleHud', key: 'hud', x: 0, y: 0, group: 'hud' }];
  for (let i = 0; i < handCount; i += 1) {
    list.push({
      template: 'handCard',
      key: `hand-${i}`,
      x: 20 + i * 72,
      y: 654,
      group: 'hand',
    });
  }
  void includeElixirProgress;
  return list;
}

export { elixirGradients };
