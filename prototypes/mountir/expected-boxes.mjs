// Independent formula-based expected box oracle for M35 prototype self-consistency.
// Pure function of (compiled template, placement, logical slot values). Never reads VecInstance
// Float32Array buffers — so comparing against drawPlan.getLogicalBoxes() checks the actual
// GPU-facing instance bytes (rect + translate matrix) against the independent spec formula.

import { PRIM_MODE } from './batch/instance-layout.mjs';
import { PRIM_MODE_GLYPH } from './shaders.mjs';
import { glyphSlotIndex, glyphUvRect, ATLAS_GLYPH_COUNT } from './text-atlas.mjs';
import { computeProgressBox, computeTextSlotGeometry } from './draw-plan.mjs';

export const MAX_ABS_DIFF_TOLERANCE_PX = 0.01;

export function computeExpectedVecBoxes(compiled, placement, logicalSlotValues, glyphMetrics) {
  const ox = Math.fround(placement.x || 0);
  const oy = Math.fround(placement.y || 0);
  const offX = Math.fround(placement.offsetX || 0);
  const offY = Math.fround(placement.offsetY || 0);
  // src/runtime/geometry.mjs absoluteRect: f32(base + offset) in f32 steps
  const tx = Math.fround(ox + offX);
  const ty = Math.fround(oy + offY);
  const boxes = [];

  for (const node of compiled.nodes) {
    if (node.kind === 'progress') {
      const s = node.slots.find((sl) => sl.type === 'progress');
      const p = s && Object.prototype.hasOwnProperty.call(logicalSlotValues, s.name)
        ? logicalSlotValues[s.name]
        : node.initialProgress;
      const localTrack = [node.box[0], node.box[1], node.box[0] + node.box[2], node.box[1] + node.box[3]];
      const localFill = computeProgressBox(node, p);
      for (const [label, lr, kindTag] of [['track', localTrack, 'fill'], ['fill', localFill, 'fill']]) {
        boxes.push({
          componentKey: placement.key,
          nodeId: node.id,
          partLabel: `${node.id}:${label}`,
          kind: 'vector',
          primMode: PRIM_MODE.FILL,
          glyphIndex: null,
          rect: [
            Math.fround(Math.fround(lr[0]) + tx),
            Math.fround(Math.fround(lr[1]) + ty),
            Math.fround(Math.fround(lr[2]) + tx),
            Math.fround(Math.fround(lr[3]) + ty),
          ],
          kindTag,
        });
      }
    } else if (node.kind === 'text') {
      if (node.prototypeTextBlock) {
        boxes.push({
          componentKey: placement.key,
          nodeId: node.id,
          partLabel: `${node.id}:prototypeTextBlock`,
          kind: 'vector',
          primMode: PRIM_MODE.FILL,
          glyphIndex: null,
          rect: [
            Math.fround(Math.fround(node.box[0]) + tx),
            Math.fround(Math.fround(node.box[1]) + ty),
            Math.fround(Math.fround(node.box[0] + node.box[2]) + tx),
            Math.fround(Math.fround(node.box[1] + node.box[3]) + ty),
          ],
        });
      } else {
        const s = node.slots.find((sl) => sl.type === 'text');
        const text = s && Object.prototype.hasOwnProperty.call(logicalSlotValues, s.name)
          ? logicalSlotValues[s.name]
          : node.text;
        const str = String(text);
        const geo = computeTextSlotGeometry(node, glyphMetrics);
        const codes = [];
        for (let i = 0; i < str.length && codes.length < geo.maxChars; i += 1) {
          const gi = glyphSlotIndex(str.charCodeAt(i));
          if (gi >= 0) codes.push(gi);
        }
        for (let i = 0; i < geo.maxChars; i += 1) {
          const lx0 = Math.fround(geo.baseX + i * geo.stepX);
          const ly0 = Math.fround(geo.startY);
          const lx1 = Math.fround(lx0 + geo.quadW);
          const ly1 = Math.fround(ly0 + geo.quadH);
          boxes.push({
            componentKey: placement.key,
            nodeId: node.id,
            partLabel: `${node.id}:glyph${i}`,
            kind: 'glyph',
            active: i < codes.length,
            primMode: PRIM_MODE_GLYPH,
            glyphIndex: i < codes.length ? codes[i] : -1,
            rect: [
              Math.fround(lx0 + tx),
              Math.fround(ly0 + ty),
              Math.fround(lx1 + tx),
              Math.fround(ly1 + ty),
            ],
          });
        }
      }
    } else {
      const primMode = node.kind === 'ring' ? PRIM_MODE.RING : (node.kind === 'gradient' ? PRIM_MODE.GRADIENT : PRIM_MODE.FILL);
      boxes.push({
        componentKey: placement.key,
        nodeId: node.id,
        partLabel: `${node.id}:${node.kind}`,
        kind: node.kind,
        primMode,
        glyphIndex: null,
        rect: [
          Math.fround(Math.fround(node.box[0]) + tx),
          Math.fround(Math.fround(node.box[1]) + ty),
          Math.fround(Math.fround(node.box[0] + node.box[2]) + tx),
          Math.fround(Math.fround(node.box[1] + node.box[3]) + ty),
        ],
      });
    }
  }
  return boxes;
}

export function compareLogicalBoxes(actual, expected, tolerancePx = MAX_ABS_DIFF_TOLERANCE_PX) {
  if (!Array.isArray(actual) || !Array.isArray(expected)) {
    throw new TypeError('compareLogicalBoxes: actual and expected must be arrays');
  }
  if (actual.length !== expected.length) {
    return {
      ok: false,
      countActual: actual.length,
      countExpected: expected.length,
      countMismatch: true,
      maxAbsDiffPx: Infinity,
      mismatches: [{ reason: `count mismatch: actual=${actual.length} expected=${expected.length}` }],
      tolerancePx,
    };
  }
  let maxAbsDiffPx = 0;
  let sumAbsDiffPx = 0;
  let comparedCoords = 0;
  const mismatches = [];
  for (let i = 0; i < actual.length; i += 1) {
    const a = actual[i];
    const e = expected[i];
    const labelMatch = (a.primMode === e.primMode)
      && (a.glyphIndex === e.glyphIndex || (a.glyphIndex === null && e.glyphIndex === null));
    let localMax = 0;
    for (let c = 0; c < 4; c += 1) {
      const d = Math.abs(a.rect[c] - e.rect[c]);
      if (d > localMax) localMax = d;
      if (d > maxAbsDiffPx) maxAbsDiffPx = d;
      sumAbsDiffPx += d;
      comparedCoords += 1;
    }
    const glyphMatch = e.glyphIndex === null || e.glyphIndex === undefined || a.glyphIndex === e.glyphIndex;
    if (localMax > tolerancePx || !labelMatch || !glyphMatch) {
      mismatches.push({
        index: i,
        componentKey: a.componentKey,
        expectedPart: e.partLabel,
        actualRect: a.rect,
        expectedRect: e.rect,
        maxAbsDiffPx: localMax,
        primModeActual: a.primMode,
        primModeExpected: e.primMode,
        glyphActual: a.glyphIndex,
        glyphExpected: e.glyphIndex,
      });
    }
  }
  return {
    ok: mismatches.length === 0 && maxAbsDiffPx <= tolerancePx,
    countActual: actual.length,
    countExpected: expected.length,
    countMismatch: false,
    maxAbsDiffPx,
    meanAbsDiffPx: comparedCoords > 0 ? sumAbsDiffPx / comparedCoords : 0,
    comparedCoords,
    comparedBoxes: actual.length,
    mismatches: mismatches.slice(0, 20),
    mismatchCount: mismatches.length,
    tolerancePx,
  };
}

export { glyphUvRect, ATLAS_GLYPH_COUNT };
