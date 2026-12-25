// Parameter data table (audit/docs/03 §3.4). Every row is 128 f32 slots:
//   WebGL2: 32 texels x RGBA32F, fetched with texelFetch (no filtering).
//   slot s of row r lives at texel (s / 4, r), component (s % 4).
// Gradient row layout (rowKind 0x01):
//   0 rowKind | 1 fieldCount | 2 versionTag | 3 reserved
//   4-5 box(w,h) | 6-7 dir | 8 len | 9-10 originOffset | 11 repeat | 12 stopCount
//   13..52 eight stops x [r, g, b, a, pos] (40 slots)
// Stop positions are in pixels along the gradient line, matching the baseline
// parseGradientStops()/GRADIENT_FRAGMENT contract (c8b2f04 renderer.js:969-1035, 341-430).

export const PARAM_ROW_FLOATS = 128;
export const PARAM_TEXELS_PER_ROW = PARAM_ROW_FLOATS / 4;
export const PARAM_ROW_KIND = Object.freeze({
  GRADIENT_LINEAR: 0x01,
  GRADIENT_RADIAL: 0x02,
  DASH_PATH: 0x03,
  BACKGROUND_LAYERS: 0x04,
  FILTER_CHAIN: 0x07,
});
export const GRADIENT_SLOTS = Object.freeze({
  rowKind: 0,
  fieldCount: 1,
  versionTag: 2,
  reserved: 3,
  boxW: 4,
  boxH: 5,
  dirX: 6,
  dirY: 7,
  length: 8,
  originOffX: 9,
  originOffY: 10,
  repeat: 11,
  stopCount: 12,
  stopBase: 13,
  stopStride: 5,
  maxStops: 8,
});
export const MAX_GRADIENT_STOPS = GRADIENT_SLOTS.maxStops;

function finite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${label}: expected finite number, got ${value}`);
  }
  return value;
}

export function gradientLineLength(boxW, boxH, dir) {
  finite(boxW, 'gradientLineLength boxW');
  finite(boxH, 'gradientLineLength boxH');
  if (!dir || typeof dir.length !== 'number' || dir.length !== 2) throw new TypeError('gradientLineLength: dir must be [dx, dy]');
  finite(dir[0], 'gradientLineLength dir[0]');
  finite(dir[1], 'gradientLineLength dir[1]');
  return Math.abs(boxW * dir[0]) + Math.abs(boxH * dir[1]);
}

// CSS-style linear-gradient geometry matching baseline parseLinear (angleOf/parseLinear):
// 180deg => dir (0,1), len = boxH; 90deg => dir (1,0), len = boxW.
export function buildGradientSpec({ angleDeg = 180, box, stops }) {
  if (!box || typeof box.length !== 'number' || box.length !== 2) throw new TypeError('gradient box: expected [w, h]');
  const [boxW, boxH] = Array.from(box).map((v, i) => finite(v, `gradient box[${i}]`));
  if (boxW < 0 || boxH < 0) throw new RangeError(`gradient box: dimensions must be >= 0, got [${boxW}, ${boxH}]`);
  const angle = (finite(angleDeg, 'gradient angleDeg') * Math.PI) / 180;
  const rawDir = [Math.sin(angle), -Math.cos(angle)];
  const dir = [Math.abs(rawDir[0]) < 1e-12 ? 0 : rawDir[0], Math.abs(rawDir[1]) < 1e-12 ? 0 : rawDir[1]];
  const len = gradientLineLength(boxW, boxH, dir);
  if (!(len > 0)) throw new RangeError('gradient length must be positive');
  if (!Array.isArray(stops) || stops.length < 2 || stops.length > MAX_GRADIENT_STOPS) {
    throw new RangeError(`gradient stops: expected 2..${MAX_GRADIENT_STOPS} stops, got ${stops ? stops.length : stops}`);
  }
  const encodedStops = stops.map((stop, index) => {
    if (!stop || !Array.isArray(stop.color) || stop.color.length !== 4) {
      throw new TypeError(`gradient stop[${index}].color: expected [r, g, b, a]`);
    }
    const color = stop.color.map((c, ci) => finite(c, `gradient stop[${index}].color[${ci}]`));
    const posNorm = finite(stop.pos, `gradient stop[${index}].pos`);
    if (posNorm < 0 || posNorm > 1) throw new RangeError(`gradient stop[${index}].pos must be in [0, 1], got ${posNorm}`);
    return { color, pos: posNorm * len };
  });
  return {
    box: [boxW, boxH],
    dir,
    len,
    originOffset: [0, 0],
    repeat: 0,
    stops: encodedStops,
  };
}

export function encodeGradientRow(spec) {
  if (!spec || typeof spec !== 'object') throw new TypeError('encodeGradientRow: expected spec object');
  const box = spec.box && spec.box.length === 2 ? Array.from(spec.box).map((v, i) => finite(v, `spec.box[${i}]`)) : null;
  const dir = spec.dir && spec.dir.length === 2 ? Array.from(spec.dir).map((v, i) => finite(v, `spec.dir[${i}]`)) : null;
  if (!box || !dir) throw new TypeError('encodeGradientRow: box and dir are required');
  const len = finite(spec.len, 'spec.len');
  if (len < 0) throw new RangeError(`spec.len must be >= 0, got ${len}`);
  const originOffset = spec.originOffset ? Array.from(spec.originOffset).map((v, i) => finite(v, `spec.originOffset[${i}]`)) : [0, 0];
  if (originOffset.length !== 2) throw new TypeError('encodeGradientRow: originOffset must have 2 entries');
  const repeat = spec.repeat === undefined ? 0 : finite(spec.repeat, 'spec.repeat');
  if (!Array.isArray(spec.stops) || spec.stops.length < 2 || spec.stops.length > MAX_GRADIENT_STOPS) {
    throw new RangeError(`encodeGradientRow: expected 2..${MAX_GRADIENT_STOPS} stops, got ${spec.stops ? spec.stops.length : spec.stops}`);
  }
  const stopCount = spec.stops.length;
  const row = new Float32Array(PARAM_ROW_FLOATS);
  row[GRADIENT_SLOTS.rowKind] = PARAM_ROW_KIND.GRADIENT_LINEAR;
  row[GRADIENT_SLOTS.fieldCount] = stopCount * GRADIENT_SLOTS.stopStride;
  row[GRADIENT_SLOTS.versionTag] = 1;
  row[GRADIENT_SLOTS.reserved] = 0;
  row[GRADIENT_SLOTS.boxW] = box[0];
  row[GRADIENT_SLOTS.boxH] = box[1];
  row[GRADIENT_SLOTS.dirX] = dir[0];
  row[GRADIENT_SLOTS.dirY] = dir[1];
  row[GRADIENT_SLOTS.length] = len;
  row[GRADIENT_SLOTS.originOffX] = originOffset[0];
  row[GRADIENT_SLOTS.originOffY] = originOffset[1];
  row[GRADIENT_SLOTS.repeat] = repeat;
  row[GRADIENT_SLOTS.stopCount] = stopCount;
  for (let i = 0; i < stopCount; i += 1) {
    const stop = spec.stops[i];
    if (!stop || !Array.isArray(stop.color) || stop.color.length !== 4) {
      throw new TypeError(`encodeGradientRow: stop[${i}].color must be [r, g, b, a]`);
    }
    const base = GRADIENT_SLOTS.stopBase + i * GRADIENT_SLOTS.stopStride;
    for (let c = 0; c < 4; c += 1) row[base + c] = finite(stop.color[c], `stop[${i}].color[${c}]`);
    const stopPos = finite(stop.pos, `stop[${i}].pos`);
    if (stopPos < 0) throw new RangeError(`stop[${i}].pos must be >= 0, got ${stopPos}`);
    row[base + 4] = stopPos;
  }
  return row;
}

export function decodeGradientRow(row) {
  if (!row || row.length !== PARAM_ROW_FLOATS) {
    throw new RangeError(`decodeGradientRow: expected Float32Array(${PARAM_ROW_FLOATS})`);
  }
  const rowKind = row[GRADIENT_SLOTS.rowKind];
  if (rowKind !== PARAM_ROW_KIND.GRADIENT_LINEAR) {
    throw new Error(`decodeGradientRow: unsupported rowKind ${rowKind}`);
  }
  const rawStopCount = row[GRADIENT_SLOTS.stopCount];
  if (!Number.isFinite(rawStopCount) || !Number.isInteger(rawStopCount)) {
    throw new Error(`decodeGradientRow: invalid stopCount ${rawStopCount}`);
  }
  const stopCount = rawStopCount;
  if (stopCount < 1 || stopCount > MAX_GRADIENT_STOPS) {
    throw new Error(`decodeGradientRow: invalid stopCount ${stopCount}`);
  }
  const stops = [];
  for (let i = 0; i < stopCount; i += 1) {
    const base = GRADIENT_SLOTS.stopBase + i * GRADIENT_SLOTS.stopStride;
    stops.push({
      color: [row[base], row[base + 1], row[base + 2], row[base + 3]],
      pos: row[base + 4],
    });
  }
  return {
    rowKind,
    fieldCount: row[GRADIENT_SLOTS.fieldCount],
    versionTag: row[GRADIENT_SLOTS.versionTag],
    reserved: row[GRADIENT_SLOTS.reserved],
    box: [row[GRADIENT_SLOTS.boxW], row[GRADIENT_SLOTS.boxH]],
    dir: [row[GRADIENT_SLOTS.dirX], row[GRADIENT_SLOTS.dirY]],
    len: row[GRADIENT_SLOTS.length],
    originOffset: [row[GRADIENT_SLOTS.originOffX], row[GRADIENT_SLOTS.originOffY]],
    repeat: row[GRADIENT_SLOTS.repeat],
    stopCount,
    stops,
  };
}

// Renderer side coordinate for a logical slot (for the shader's texelFetch(ivec2(slot/4, row))).
export function paramSlotTexel(slot) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= PARAM_ROW_FLOATS) {
    throw new RangeError(`paramSlotTexel: slot out of range: ${slot}`);
  }
  return { texelX: Math.floor(slot / 4), component: slot % 4 };
}

export class ParamTableBuilder {
  constructor() {
    this._rows = [];
  }

  get rowCount() {
    return this._rows.length;
  }

  addRow(row) {
    if (!row || typeof row.length !== 'number' || row.length !== PARAM_ROW_FLOATS) {
      throw new RangeError(`ParamTableBuilder.addRow: expected ${PARAM_ROW_FLOATS} floats`);
    }
    for (let i = 0; i < PARAM_ROW_FLOATS; i += 1) {
      if (typeof row[i] !== 'number' || !Number.isFinite(row[i])) {
        throw new RangeError(`ParamTableBuilder.addRow: row[${i}] expected finite number, got ${row[i]}`);
      }
    }
    this._rows.push(Float32Array.from(row));
    return this._rows.length - 1;
  }

  addGradient(rowSpec) {
    return this.addRow(encodeGradientRow(rowSpec));
  }

  build() {
    const height = Math.max(1, this._rows.length);
    const data = new Float32Array(height * PARAM_ROW_FLOATS);
    for (let i = 0; i < this._rows.length; i += 1) data.set(this._rows[i], i * PARAM_ROW_FLOATS);
    return {
      width: PARAM_TEXELS_PER_ROW,
      height,
      floatsPerRow: PARAM_ROW_FLOATS,
      rowCount: this._rows.length,
      data,
    };
  }
}
