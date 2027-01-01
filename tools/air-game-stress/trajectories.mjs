/**
 * Deterministic seeded input-trajectory generator for real-game stress runs.
 *
 * Trajectories describe ONLY the in-gameplay operations inside the window
 * [0, durationMs): the runner performs "enter gameplay" clicks separately so
 * that both arms (original vs audit) replay the exact same timeline once
 * entry is aligned. Pure Node built-ins; no browser/DOM/fs access.
 *
 * Same (gameId, seed, durationMs) => byte-identical JSON on every call.
 */

export const VIEWPORT = Object.freeze({ width: 1280, height: 800 });

export const STRESS_GAME_IDS = Object.freeze([
  'metro-dash',
  'clash-royale',
  'brick-breaker',
  'boxhead',
]);

/** mulberry32 PRNG -> function returning float in [0, 1). */
export function mulberry32(seed) {
  let a = Number(seed) >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function finiteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`buildTrajectory: ${label} must be a finite number, got ${String(value)}`);
  }
  return value;
}

function keyEvent(atMs, key, holdMs = 30) {
  return {
    atMs,
    kind: 'key',
    key: key.key,
    code: key.code,
    keyCode: key.keyCode,
    holdMs,
  };
}

function mouseClickEvent(atMs, x, y, holdMs = 30) {
  return { atMs, kind: 'mouseClick', x, y, button: 'left', holdMs };
}

function mouseMoveEvent(atMs, x, y) {
  return { atMs, kind: 'mouseMove', x, y };
}

const METRO_POOL = Object.freeze([
  { key: 'a', code: 'KeyA', keyCode: 65 },
  { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  { key: 'd', code: 'KeyD', keyCode: 68 },
  { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  { key: ' ', code: 'Space', keyCode: 32 },
  { key: 'w', code: 'KeyW', keyCode: 87 },
  { key: 's', code: 'KeyS', keyCode: 83 },
  { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
]);

const DIGIT_POOL = Object.freeze([
  { key: '1', code: 'Digit1', keyCode: 49 },
  { key: '2', code: 'Digit2', keyCode: 50 },
  { key: '3', code: 'Digit3', keyCode: 51 },
  { key: '4', code: 'Digit4', keyCode: 52 },
]);

const BOXHEAD_MOVE_POOL = Object.freeze([
  { key: 'w', code: 'KeyW', keyCode: 87 },
  { key: 'a', code: 'KeyA', keyCode: 65 },
  { key: 's', code: 'KeyS', keyCode: 83 },
  { key: 'd', code: 'KeyD', keyCode: 68 },
]);

function buildMetroDash(rng, durationMs) {
  const events = [];
  for (let t = 0; t < durationMs; t += 220) {
    const pick = METRO_POOL[Math.floor(rng() * METRO_POOL.length)];
    events.push(keyEvent(t, pick, 30));
  }
  return events;
}

function buildClashRoyale(rng, durationMs) {
  const events = [];
  const W = VIEWPORT.width;
  const H = VIEWPORT.height;
  for (let t = 0; t < durationMs; t += 1600) {
    const pick = DIGIT_POOL[Math.floor(rng() * DIGIT_POOL.length)];
    events.push(keyEvent(t, pick, 30));
    const rx = 0.22 + rng() * (0.78 - 0.22);
    const ry = 0.62 + rng() * (0.78 - 0.62);
    const x = Math.round(W * rx);
    const y = Math.round(H * ry);
    if (t + 120 < durationMs) events.push(mouseClickEvent(t + 120, x, y, 30));
  }
  return events;
}

function buildBrickBreaker(rng, durationMs) {
  const events = [];
  const W = VIEWPORT.width;
  const H = VIEWPORT.height;
  const y = Math.round(H * 0.88);
  const minX = W * 0.2;
  const maxX = W * 0.8;
  for (let t = 0; t < durationMs; t += 100) {
    const base = W * (0.5 + 0.3 * Math.sin((2 * Math.PI * t) / 1600));
    const jitter = (rng() - 0.5) * W * 0.04;
    const x = Math.round(Math.min(maxX, Math.max(minX, base + jitter)));
    events.push(mouseMoveEvent(t, x, y));
    if (t % 2000 === 0) events.push(mouseClickEvent(t, x, y, 30));
  }
  return events;
}

function buildBoxhead(rng, durationMs) {
  const events = [];
  const W = VIEWPORT.width;
  const H = VIEWPORT.height;
  for (let t = 0; t < durationMs; t += 200) {
    const move = BOXHEAD_MOVE_POOL[Math.floor(rng() * BOXHEAD_MOVE_POOL.length)];
    events.push(keyEvent(t, move, 120));
    const aimX = Math.round(W * (0.2 + rng() * 0.6));
    const aimY = Math.round(H * (0.2 + rng() * 0.5));
    events.push(mouseMoveEvent(t, aimX, aimY));
    if (t % 600 === 0 && t + 40 < durationMs) events.push(mouseClickEvent(t + 40, aimX, aimY, 40));
  }
  return events;
}

const BUILDERS = Object.freeze({
  'metro-dash': buildMetroDash,
  'clash-royale': buildClashRoyale,
  'brick-breaker': buildBrickBreaker,
  boxhead: buildBoxhead,
});

/**
 * Build a deterministic, deeply frozen, atMs-ascending action timeline for
 * `gameId` covering [0, durationMs).
 *
 * @param {string} gameId one of STRESS_GAME_IDS
 * @param {{ seed?: number, durationMs?: number }} [options]
 */
export function buildTrajectory(gameId, options = {}) {
  const builder = BUILDERS[gameId];
  if (!builder) throw new RangeError(`buildTrajectory: unknown gameId ${JSON.stringify(gameId)}`);
  const seed = options.seed === undefined ? 0 : finiteNumber(options.seed, 'seed');
  const durationMs = options.durationMs === undefined ? 10000 : finiteNumber(options.durationMs, 'durationMs');
  if (durationMs <= 0) throw new RangeError('buildTrajectory: durationMs must be > 0');
  const rng = mulberry32(seed);
  const events = builder(rng, durationMs);
  // Stable sort by atMs (equal timestamps keep generation order: key/move before click).
  events.sort((a, b) => a.atMs - b.atMs);
  for (const ev of events) deepFreeze(ev);
  return deepFreeze(events);
}

/**
 * Half-open window slice: events with fromMs <= atMs < toMs, order preserved.
 */
export function sliceTimeline(events, fromMs, toMs) {
  if (!Array.isArray(events)) throw new TypeError('sliceTimeline: events must be an array');
  finiteNumber(fromMs, 'fromMs');
  finiteNumber(toMs, 'toMs');
  if (toMs < fromMs) throw new RangeError('sliceTimeline: toMs must be >= fromMs');
  const out = events.filter((ev) => ev && ev.atMs >= fromMs && ev.atMs < toMs);
  return Object.freeze(out);
}
