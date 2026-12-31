/**
 * JS parity oracle for the animation kernel tests: decodes the same static
 * StyleRecord v2 + UST1 tables the Rust kernel consumes and runs the
 * production `sampleAnimatedStyle` / `createTransitionRegistry` code from
 * `src/air-runtime/render-plan-anim-records.mjs`, then compares the resulting
 * expected paint values against the decoded Rust output row / side tables.
 */

import {
  SIDE_V2_ANIMATION_DIRECTION,
  SIDE_V2_ANIMATION_ENTRY_KIND,
  SIDE_V2_EASING_KEYWORD,
  SIDE_V2_EASING_KIND,
  SIDE_V2_FILL_MODE,
  SIDE_V2_ITERATION_KIND,
  SIDE_V2_PLAY_STATE,
  SIDE_V2_STEPS_POSITION,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { sampleAnimatedStyle, createTransitionRegistryOracle } from '../../src/air-runtime/render-plan-anim-records.mjs';
import { decodeStyleRecordV2Strict } from '../../src/air-contracts/style-record-v2.mjs';
import { f32OfWord, SIDE_REF_NONE, transformPctFlagsFromRow } from './wasm.mjs';

const clamp01 = (v) => (v < 0 ? 0 : (v > 1 ? 1 : v));
const finiteOr = (v, fallback) => (Number.isFinite(v) ? v : fallback);

const EASING_KEYWORD_TOKEN = new Map([
  [SIDE_V2_EASING_KEYWORD.linear, 'linear'],
  [SIDE_V2_EASING_KEYWORD.ease, 'ease'],
  [SIDE_V2_EASING_KEYWORD.easeIn, 'ease-in'],
  [SIDE_V2_EASING_KEYWORD.easeOut, 'ease-out'],
  [SIDE_V2_EASING_KEYWORD.easeInOut, 'ease-in-out'],
  [SIDE_V2_EASING_KEYWORD.stepStart, 'step-start'],
  [SIDE_V2_EASING_KEYWORD.stepEnd, 'step-end'],
]);
const STEPS_POSITION_TOKEN = new Map([
  [SIDE_V2_STEPS_POSITION.jumpStart, 'jump-start'],
  [SIDE_V2_STEPS_POSITION.jumpEnd, 'jump-end'],
  [SIDE_V2_STEPS_POSITION.jumpNone, 'jump-none'],
  [SIDE_V2_STEPS_POSITION.jumpBoth, 'jump-both'],
  [SIDE_V2_STEPS_POSITION.start, 'start'],
  [SIDE_V2_STEPS_POSITION.end, 'end'],
]);
const DIRECTION_NAME = new Map([
  [SIDE_V2_ANIMATION_DIRECTION.normal, 'normal'],
  [SIDE_V2_ANIMATION_DIRECTION.reverse, 'reverse'],
  [SIDE_V2_ANIMATION_DIRECTION.alternate, 'alternate'],
  [SIDE_V2_ANIMATION_DIRECTION.alternateReverse, 'alternate-reverse'],
]);
const FILL_MODE_NAME = new Map([
  [SIDE_V2_FILL_MODE.none, 'none'],
  [SIDE_V2_FILL_MODE.forwards, 'forwards'],
  [SIDE_V2_FILL_MODE.backwards, 'backwards'],
  [SIDE_V2_FILL_MODE.both, 'both'],
]);
const PLAY_STATE_NAME = new Map([
  [SIDE_V2_PLAY_STATE.running, 'running'],
  [SIDE_V2_PLAY_STATE.paused, 'paused'],
]);

export function easingTimingString(entry) {
  const kind = entry.easingKind >>> 0;
  if (kind === SIDE_V2_EASING_KIND.keyword) {
    const token = EASING_KEYWORD_TOKEN.get(entry.easingKeyword >>> 0);
    return token !== undefined ? token : null;
  }
  if (kind === SIDE_V2_EASING_KIND.cubicBezier) {
    const x1 = Number(entry.bezierX1);
    const y1 = Number(entry.bezierY1);
    const x2 = Number(entry.bezierX2);
    const y2 = Number(entry.bezierY2);
    if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
    return `cubic-bezier(${x1}, ${y1}, ${x2}, ${y2})`;
  }
  if (kind === SIDE_V2_EASING_KIND.steps) {
    const count = Number(entry.stepsCount);
    const position = STEPS_POSITION_TOKEN.get(entry.stepsPosition >>> 0);
    if (!Number.isInteger(count) || count < 1 || position === undefined) return null;
    return `steps(${count}, ${position})`;
  }
  return null;
}

/** Mirror of `v2AnimationStyleFromRow` over a decoded UST1 animations row. */
export function animationStyleFromRow(row, strings) {
  if (!row || !Array.isArray(row.entries)) return null;
  const animations = [];
  const transitions = [];
  for (const entry of row.entries) {
    const timingFunction = easingTimingString(entry);
    if (timingFunction === null) return null;
    const duration = Number(entry.duration);
    const delay = Number(entry.delay);
    if (!Number.isFinite(duration) || !Number.isFinite(delay)) return null;
    const entryKind = entry.entryKind >>> 0;
    if (entryKind === SIDE_V2_ANIMATION_ENTRY_KIND.animation) {
      let name = null;
      const keyframesId = entry.keyframesRef >>> 0;
      if (keyframesId !== 0) {
        const value = strings[keyframesId - 1];
        if (typeof value !== 'string') return null;
        name = value;
      }
      const direction = DIRECTION_NAME.get(entry.direction >>> 0);
      const fillMode = FILL_MODE_NAME.get(entry.fillMode >>> 0);
      const playState = PLAY_STATE_NAME.get(entry.playState >>> 0);
      if (!direction || !fillMode || !playState) return null;
      const iterationKind = entry.iterationKind >>> 0;
      let iterationCount;
      if (iterationKind === SIDE_V2_ITERATION_KIND.infinite) iterationCount = 'infinite';
      else if (iterationKind === SIDE_V2_ITERATION_KIND.finite) {
        iterationCount = Number(entry.iterationCount);
        if (!Number.isFinite(iterationCount) || !(iterationCount > 0)) return null;
      } else {
        return null;
      }
      animations.push({ name, duration, delay, timingFunction, iterationCount, direction, fillMode, playState });
    } else if (entryKind === SIDE_V2_ANIMATION_ENTRY_KIND.transition) {
      let property = 'all';
      const propertyId = entry.propertyId >>> 0;
      if (propertyId !== 0) {
        const value = strings[propertyId - 1];
        if (typeof value !== 'string') return null;
        property = value;
      }
      transitions.push({ property, duration, delay, timingFunction });
    } else {
      return null;
    }
  }
  if (animations.length === 0 && transitions.length === 0) return null;
  return { animations, transitions };
}

function normalizeShadowLayer(layer) {
  return {
    x: finiteOr(layer.offsetX, 0),
    y: finiteOr(layer.offsetY, 0),
    blur: Math.max(0, finiteOr(layer.blur, 0)),
    spread: finiteOr(layer.spread, 0),
    color: layer.color.map((c) => clamp01(Number(c))),
    inset: layer.inset === true,
  };
}

function normalizeTextLayer(layer) {
  const color = layer.color.map((c) => clamp01(Number(c)));
  if (!(color[3] > 0)) return null;
  return {
    x: finiteOr(layer.offsetX, 0),
    y: finiteOr(layer.offsetY, 0),
    blur: Math.max(0, finiteOr(layer.blur, 0)),
    color,
  };
}

function cleanMatrix(matrix) {
  return matrix.map((v) => (Math.abs(v) < 1e-12 ? 0 : v));
}

/** Mirror of `style_row::decode_style_row` (valid-input subset). */
export function decodeStatic(row, tables) {
  const refOf = (word) => (word === 0 || word === SIDE_REF_NONE ? 0 : word);
  const opacity = (row[83] >>> 0) === 0 ? 1 : clamp01(f32OfWord(row[84]));
  const fontSizeRaw = (row[75] >>> 0) === 1 ? f32OfWord(row[76]) : 16;
  const fontSize = Number.isFinite(fontSizeRaw) && fontSizeRaw > 0 ? fontSizeRaw : 16;
  const borderWidths = [0, 0, 0, 0];
  for (let i = 0; i < 4; i += 1) {
    const unit = row[35 + i * 2] >>> 0;
    borderWidths[i] = unit === 1 ? Math.max(0, f32OfWord(row[36 + i * 2])) : 0;
  }
  const borderWidth = Math.max(...borderWidths);
  const borderStyle = row[86] >>> 0;
  const visibility = row[87] >>> 0;
  const bgColor = [f32OfWord(row[89]), f32OfWord(row[90]), f32OfWord(row[91]), f32OfWord(row[92])];
  const color = [f32OfWord(row[93]), f32OfWord(row[94]), f32OfWord(row[95]), f32OfWord(row[96])];
  const borderColor = [f32OfWord(row[97]), f32OfWord(row[98]), f32OfWord(row[99]), f32OfWord(row[100])];
  const radius = [
    Math.max(0, f32OfWord(row[101])),
    Math.max(0, f32OfWord(row[102])),
    Math.max(0, f32OfWord(row[103])),
    Math.max(0, f32OfWord(row[104])),
  ];
  let transform = [1, 0, 0, 1, 0, 0];
  const transformRef = refOf(row[110] >>> 0);
  if (transformRef !== 0) {
    const trow = tables.transforms[transformRef - 1];
    const matrix = trow.matrix.map(Number);
    const tx = Number(trow.translatePercentX || 0);
    const ty = Number(trow.translatePercentY || 0);
    const cx = Number(trow.translatePercentCrossX || 0);
    const cy = Number(trow.translatePercentCrossY || 0);
    transform = tx === 0 && ty === 0 && cx === 0 && cy === 0 ? matrix : cleanMatrix(matrix);
  }
  let boxShadow = [];
  let textShadow = [];
  const shadowRef = refOf(row[109] >>> 0);
  if (shadowRef !== 0) {
    const srow = tables.shadows[shadowRef - 1];
    const layers = srow.layers || [];
    if ((srow.target >>> 0) === 1) {
      boxShadow = layers.map(normalizeShadowLayer);
    } else if ((srow.target >>> 0) === 2) {
      textShadow = layers.map(normalizeTextLayer).filter(Boolean);
    } else if ((srow.target >>> 0) === 3) {
      const b = srow.boxLayers >>> 0;
      const t = srow.textLayers >>> 0;
      boxShadow = layers.slice(0, b).map(normalizeShadowLayer);
      textShadow = layers.slice(b, b + t).map(normalizeTextLayer).filter(Boolean);
    }
  }
  const animationRef = refOf(row[116] >>> 0);
  return {
    opacity,
    fontSize,
    borderWidths,
    borderWidth,
    borderStyle,
    visibility,
    bgColor,
    color,
    borderColor,
    radius,
    transform,
    boxShadow,
    textShadow,
    animationRef,
  };
}

/** Normalized style object accepted by production `sampleAnimatedStyle`. */
export function jsStyleForSample(staticInfo, animations) {
  return {
    opacity: staticInfo.opacity,
    transform: staticInfo.transform.slice(),
    color: staticInfo.color.slice(),
    bgColor: staticInfo.bgColor.slice(),
    borderColor: staticInfo.borderColor.slice(),
    borderWidths: staticInfo.borderWidths.slice(),
    borderWidth: staticInfo.borderWidth,
    borderStyle: staticInfo.borderStyle,
    radius: staticInfo.radius.slice(),
    visibility: staticInfo.visibility,
    fontSize: staticInfo.fontSize,
    shadowRef: staticInfo.boxShadow.map((l) => ({ ...l, color: l.color.slice() })),
    textShadowRef: staticInfo.textShadow.map((l) => ({ ...l, color: l.color.slice() })),
    animations,
  };
}

export function captureComputedForRegistry(staticInfo) {
  return {
    opacity: clamp01(staticInfo.opacity),
    transform: staticInfo.transform.slice(),
    color: staticInfo.color.slice(),
    bgColor: staticInfo.bgColor.slice(),
    borderColor: staticInfo.borderColor.slice(),
    borderWidth: Math.max(0, staticInfo.borderWidth),
    borderStyle: staticInfo.borderStyle,
    radius: staticInfo.radius.slice(),
    visibility: staticInfo.visibility,
    shadow: staticInfo.boxShadow.map((l) => ({
      x: l.x,
      y: l.y,
      blur: Math.max(0, l.blur),
      spread: l.spread,
      color: l.color.slice(),
      inset: l.inset === true,
    })),
  };
}

/** Apply JS transition overrides onto an expected final style object. */
function applyTransitionOverrides(final, overrides) {
  if (!overrides) return;
  if (overrides.opacity !== undefined) final.opacity = overrides.opacity;
  if (overrides.transform !== undefined) final.transform = overrides.transform.slice();
  if (overrides.color !== undefined) final.color = overrides.color.slice();
  if (overrides.bgColor !== undefined) final.bgColor = overrides.bgColor.slice();
  if (overrides.borderColor !== undefined) final.borderColor = overrides.borderColor.slice();
  if (overrides.borderWidth !== undefined) {
    final.borderWidths = [overrides.borderWidth, overrides.borderWidth, overrides.borderWidth, overrides.borderWidth];
    final.borderWidth = overrides.borderWidth;
  }
  if (overrides.borderStyle !== undefined) final.borderStyle = overrides.borderStyle;
  if (overrides.radius !== undefined) final.radius = overrides.radius.slice();
  if (overrides.visibility !== undefined) final.visibility = overrides.visibility;
  if (overrides.shadow !== undefined) {
    final.boxShadow = overrides.shadow.map((l) => ({ ...l, color: l.color.slice() }));
  }
}

/**
 * Run sampleAnimatedStyle with a keyframes provider built from KEY1 specs
 * (the helper fills `keyframesOf` internally so callers only pass the same
 * `record.preview` data used for the JS side).
 */
export function runJsVisitWithKeyframes({
  row,
  tables,
  strings,
  keyframesByLowerName,
  timeMs,
  registry,
  nodeObj,
  pseudoKey = '',
  flags = 3,
}) {
  const staticInfo = decodeStatic(row, tables);
  const animRef = staticInfo.animationRef;
  const animStyle = animRef !== 0 ? animationStyleFromRow(tables.animations[animRef - 1], strings) : null;
  const final = {
    opacity: staticInfo.opacity,
    transform: staticInfo.transform.slice(),
    color: staticInfo.color.slice(),
    bgColor: staticInfo.bgColor.slice(),
    borderColor: staticInfo.borderColor.slice(),
    borderWidths: staticInfo.borderWidths.slice(),
    borderWidth: staticInfo.borderWidth,
    borderStyle: staticInfo.borderStyle,
    radius: staticInfo.radius.slice(),
    visibility: staticInfo.visibility,
    boxShadow: staticInfo.boxShadow.map((l) => ({ ...l, color: l.color.slice() })),
    textShadow: staticInfo.textShadow.map((l) => ({ ...l, color: l.color.slice() })),
  };
  let transitionAdvance = null;
  if (flags & 1 && animStyle && animStyle.animations.length > 0) {
    const style = jsStyleForSample(staticInfo, animStyle.animations);
    const provider = {};
    for (const [name, frames] of Object.entries(keyframesByLowerName || {})) {
      provider[name.trim().toLowerCase()] = frames;
    }
    const animated = sampleAnimatedStyle({
      style,
      keyframesOf: provider,
      timeMs,
      startMs: 0,
    });
    if (animated) {
      if (animated.opacity !== undefined) final.opacity = animated.opacity;
      if (animated.transform !== undefined) final.transform = animated.transform.slice();
      if (animated.color !== undefined) final.color = animated.color.slice();
      if (animated.bgColor !== undefined) final.bgColor = animated.bgColor.slice();
      if (animated.borderColor !== undefined) final.borderColor = animated.borderColor.slice();
      if (animated.borderWidths !== undefined) {
        final.borderWidths = animated.borderWidths.slice();
        final.borderWidth = animated.borderWidth;
      }
      if (animated.borderStyle !== undefined) final.borderStyle = animated.borderStyle;
      if (animated.radius !== undefined) final.radius = animated.radius.slice();
      if (animated.visibility !== undefined) final.visibility = animated.visibility;
      if (animated.shadowRef !== undefined) {
        final.boxShadow = animated.shadowRef.map((l) => ({ ...l, color: l.color.slice() }));
      }
      if (animated.textShadowRef !== undefined) {
        final.textShadow = animated.textShadowRef.map((l) => ({ ...l, color: l.color.slice() }));
      }
    }
  }
  if (flags & 2) {
    const computed = captureComputedForRegistry(staticInfo);
    const transitionRecords = animStyle ? animStyle.transitions : null;
    transitionAdvance = registry.advance({
      node: nodeObj,
      pseudo: pseudoKey,
      computed,
      transitionRecords,
      timeMs,
      startMs: 0,
    });
    applyTransitionOverrides(final, transitionAdvance.overrides);
  }
  return { final, staticInfo, transitionAdvance };
}

export { createTransitionRegistryOracle as createTransitionRegistry, sampleAnimatedStyle };

/**
 * Validate a 128-word StyleRecord v2 row through the production contract
 * decoder (`decodeStyleRecordV2Strict`), deriving `expectedTransformPctFlags`
 * from the transforms side row word 110 points to exactly like production
 * `v2WordsConsistentWithRecord`. Rev0 rows only check reserved words zero.
 */
export function assertStrictDecode(assert, row, tables, label = '') {
  const words = row instanceof Uint32Array ? row : Uint32Array.from(row);
  const schemaRev = words[0] >>> 0;
  if (schemaRev === 0) {
    const decoded = decodeStyleRecordV2Strict(words);
    assert.equal(decoded.transformPctFlags, 0, `${label} rev0 transformPctFlags`);
    return decoded;
  }
  const transformRef = words[110] >>> 0;
  let expected = null;
  if (tables && Array.isArray(tables.transforms)) {
    expected = transformRef === 0
      ? 0
      : transformPctFlagsFromRow(tables.transforms[transformRef - 1]);
  }
  return decodeStyleRecordV2Strict(
    words,
    expected === null ? undefined : { expectedTransformPctFlags: expected },
  );
}

// ---------------------------------------------------------------------------
// Comparison helpers
// ---------------------------------------------------------------------------

export function assertF32(assert, actual, expected, label, relTol = 4e-5) {
  const a = Number(actual);
  const e = Number(expected);
  if (!Number.isFinite(a) || !Number.isFinite(e)) {
    assert.equal(a, e, `${label}: non-finite mismatch (${actual} vs ${expected})`);
    return;
  }
  assert.ok(
    Math.abs(a - e) <= relTol * (1 + Math.abs(e)) + 1e-7,
    `${label}: ${a} != ${e} (relTol ${relTol})`,
  );
}

export function assertSampleMatches(assert, actual, expected, prefix = '') {
  const tag = (s) => (prefix ? `${prefix}.${s}` : s);
  assertF32(assert, actual.opacity, expected.opacity, tag('opacity'));
  for (let i = 0; i < 6; i += 1) {
    assertF32(assert, actual.transform[i], expected.transform[i], tag(`transform[${i}]`));
  }
  for (const key of ['color', 'bgColor', 'borderColor', 'radius']) {
    for (let i = 0; i < 4; i += 1) {
      assertF32(assert, actual[key][i], expected[key][i], tag(`${key}[${i}]`));
    }
  }
  for (let i = 0; i < 4; i += 1) {
    assertF32(assert, actual.borderWidths[i], expected.borderWidths[i], tag(`borderWidths[${i}]`));
  }
  assert.equal(actual.borderStyle, expected.borderStyle, tag('borderStyle'));
  assert.equal(actual.visibility, expected.visibility, tag('visibility'));
  assert.equal(actual.boxShadow.length, expected.boxShadow.length, tag('boxShadow.length'));
  for (let i = 0; i < expected.boxShadow.length; i += 1) {
    const a = actual.boxShadow[i];
    const e = expected.boxShadow[i];
    assertF32(assert, a.x, e.x, tag(`boxShadow[${i}].x`));
    assertF32(assert, a.y, e.y, tag(`boxShadow[${i}].y`));
    assertF32(assert, a.blur, e.blur, tag(`boxShadow[${i}].blur`));
    assertF32(assert, a.spread, e.spread, tag(`boxShadow[${i}].spread`));
    for (let c = 0; c < 4; c += 1) assertF32(assert, a.color[c], e.color[c], tag(`boxShadow[${i}].color[${c}]`));
    assert.equal(Boolean(a.inset), Boolean(e.inset), tag(`boxShadow[${i}].inset`));
  }
  // A sampled text-shadow row is re-decoded through the v2 text-shadow
  // normalizer by downstream render, which drops fully transparent layers;
  // compare only visible layers (alpha-0 text layers render nothing).
  const visibleText = expected.textShadow.filter((l) => l.color[3] > 0);
  assert.equal(actual.textShadow.length, visibleText.length, tag('textShadow.length'));
  for (let i = 0; i < visibleText.length; i += 1) {
    const a = actual.textShadow[i];
    const e = visibleText[i];
    assertF32(assert, a.x, e.x, tag(`textShadow[${i}].x`));
    assertF32(assert, a.y, e.y, tag(`textShadow[${i}].y`));
    assertF32(assert, a.blur, e.blur, tag(`textShadow[${i}].blur`));
    for (let c = 0; c < 4; c += 1) assertF32(assert, a.color[c], e.color[c], tag(`textShadow[${i}].color[${c}]`));
  }
}
