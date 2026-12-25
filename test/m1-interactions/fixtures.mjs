// Fixtures for the M1 public-interaction suite.
// Hand-mounted targets (deterministic, caller-owned geometry):
// - shell: deck page chrome (gradient + record text + battle button node)
// - cardTile x22: scrollable deck cards (progress + level text + selected ring)
//   plus a style/state badge node driven by a `cardStyle` state slot
//   (color/opacity/paramRow targets) for style-patch cases.
// - handCard x5: hand row with cost/level text + selected ring.

export const CARD_W = 108;
export const CARD_H = 138;
export const CARD_PITCH_X = 122;
export const ROW_PITCH = 136;
export const COLS = 3;
export const DECK_Y0 = 100;

export const STYLE_STATES = Object.freeze({
  idle: Object.freeze([0.24, 0.38, 0.68, 1]),
  hover: Object.freeze([0.9, 0.3, 0.2, 1]),
  pressed: Object.freeze([0.2, 0.8, 0.4, 1]),
  focused: Object.freeze([1, 0.85, 0.2, 1]),
});

export function buildInteractionBundle() {
  return {
    bundleId: 'm1-public-interactions',
    templates: [
      {
        name: 'deckShell',
        templateId: 'm1x.deck-shell',
        componentShapeKey: 'm1x.deck-shell/v1',
        group: 'shell',
        nodes: [
          { id: 'pageBg', kind: 'gradient', box: [0, 0, 390, 844], radii: 0, gradient: { angleDeg: 180, stops: [{ color: [0.07, 0.11, 0.21, 1], pos: 0 }, { color: [0.04, 0.07, 0.14, 1], pos: 1 }] } },
          { id: 'headerBg', kind: 'rect', box: [0, 0, 390, 86], radii: 0, color: [0.12, 0.2, 0.36, 1] },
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
          { id: 'battleBtn', kind: 'gradient', box: [92, 748, 206, 58], radii: 16, gradient: { angleDeg: 90, stops: [{ color: [0.98, 0.72, 0.18, 1], pos: 0 }, { color: [0.86, 0.44, 0.1, 1], pos: 1 }] } },
        ],
      },
      {
        name: 'cardTile',
        templateId: 'm1x.card-tile',
        componentShapeKey: 'm1x.card-tile/v1',
        group: 'cardTile',
        scissorId: 1,
        scissorRect: [12, 92, 366, 520],
        nodes: [
          { id: 'body', kind: 'gradient', box: [0, 0, CARD_W, CARD_H], radii: 10, scissorId: 1, gradient: { angleDeg: 135, stops: [{ color: [0.24, 0.38, 0.68, 1], pos: 0 }, { color: [0.1, 0.16, 0.32, 1], pos: 1 }] } },
          { id: 'artPanel', kind: 'rect', box: [8, 8, 92, 64], radii: 7, scissorId: 1, color: [0.26, 0.56, 0.9, 1] },
          { id: 'rarityBar', kind: 'progress', box: [12, 96, 84, 7], radii: 3.5, scissorId: 1, trackColor: [0.1, 0.14, 0.24, 1], fillColor: [0.35, 0.78, 1, 1], progress: 0.7, slot: { name: 'progress', type: 'progress', initial: 0.7 } },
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
            slot: { name: 'level', type: 'text', fixedWidth: 84 },
          },
          {
            id: 'selectedRing',
            kind: 'ring',
            box: [-3, -3, CARD_W + 6, CARD_H + 6],
            radii: 12,
            insets: 3,
            scissorId: 1,
            color: [1, 0.84, 0.16, 1],
            opacity: 0,
            visibleOpacity: 1,
            slot: { name: 'selected', type: 'visibility', initial: false },
          },
          {
            id: 'styleBadge',
            kind: 'rect',
            box: [84, 8, 16, 16],
            radii: 4,
            scissorId: 1,
            color: [...STYLE_STATES.idle],
            opacity: 0.5,
            slot: {
              name: 'cardStyle',
              type: 'state',
              initial: 0,
              targets: [
                { node: 'styleBadge', kind: 'color', states: [STYLE_STATES.idle, STYLE_STATES.hover, STYLE_STATES.pressed, STYLE_STATES.focused].map((c) => [...c]) },
                { node: 'styleBadge', kind: 'opacity', states: [0.5, 1, 0.75, 1] },
              ],
            },
          },
        ],
      },
      {
        name: 'handCard',
        templateId: 'm1x.hand-card',
        componentShapeKey: 'm1x.hand-card/v1',
        group: 'hand',
        nodes: [
          { id: 'cardBg', kind: 'gradient', box: [0, 0, 64, 86], radii: 8, gradient: { angleDeg: 180, stops: [{ color: [0.3, 0.48, 0.86, 1], pos: 0 }, { color: [0.13, 0.24, 0.52, 1], pos: 1 }] } },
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
            slot: { name: 'selected', type: 'visibility', initial: false },
          },
        ],
      },
    ],
  };
}

export function buildInteractionInstances() {
  const out = [{ template: 'deckShell', key: 'shell', x: 0, y: 0, group: 'shell' }];
  for (let i = 0; i < 22; i += 1) {
    const col = i % COLS;
    const row = Math.floor(i / COLS);
    const prog = 0.35 + ((i * 13) % 60) / 100;
    out.push({
      template: 'cardTile',
      key: `card-${i}`,
      x: 22 + col * CARD_PITCH_X,
      y: DECK_Y0 + row * ROW_PITCH,
      group: 'deckCards',
      slots: {
        level: String(10 + (i % 5)),
        progress: Math.round(prog * 100) / 100,
        selected: i === 2,
        cardStyle: 0,
      },
    });
  }
  for (let i = 0; i < 5; i += 1) {
    out.push({
      template: 'handCard',
      key: `hand-${i}`,
      x: 20 + i * 72,
      y: 654,
      group: 'hand',
    });
  }
  return out;
}

export function cardOrigin(i) {
  return { x: 22 + (i % COLS) * CARD_PITCH_X, y: DECK_Y0 + Math.floor(i / COLS) * ROW_PITCH };
}

export function cardCenter(key, scrollTop = 0) {
  const i = Number(key.slice(5));
  const o = cardOrigin(i);
  return { x: o.x + CARD_W / 2, y: o.y - scrollTop + CARD_H / 2 };
}
