/**
 * M542 value and inline core adapter ext-method tests.
 *
 * Self-contained (no cargo, never skipped): instantiates the committed unified
 * core `crates/audit-core/dist/audit_core.wasm` (the 11 base values exports
 * + 9 values-parse-ext + 11 inline + 3 inline-parse-ext) and exercises:
 *   1. the 9 new value adapter methods (parseShadowList, parseFontStyle,
 *      parseGradient, parseObjectPosition, parseBackgroundPosition,
 *      parseBackgroundSize, parseClipPath, parseAnimationShorthand,
 *      parseTransitionShorthand) over 316 valid + 133 invalid inputs
 *      (>=25 valid + >=10 invalid per method). The corpus itself is a
 *      contract sweep: every valid input must parse to the documented kernel
 *      record shape (STRUCTURE_CHECKS) and every invalid input must fail
 *      closed to null. Exact value-level expectations for representative
 *      inputs per method live in LITERAL_GOLDENS below, which are hand-verified
 *      CSS-spec literals; the retired JS duplicate parser's differential parity
 *      oracle that pinned every corpus record is gone with it. Per-method
 *      value-level expectations beyond the goldens live in the
 *      air-style-kernel cutover / box-extras / bg-image-kernel tests;
 *   2. strict / null-on-invalid status mapping, currentColor, lengthCtx
 *      handling, non-enumerable clip-path refBox;
 *   3. limit (status 4) and bad-UTF-8 (status 3) typed ValueCoreAdapterError;
 *   4. missing-ext fail-closed on a base-only binding (the 11 base value
 *      exports only; factory still constructs, ext calls throw
 *      MISSING_EXPORTS, never JS fallback);
 *   5. memory-view refresh safety (in-call memory.grow + mutated memory after
 *      return);
 *   6. inline `serializeEntries` parity with style.mjs `serializeStyleEntries`
 *      (round-trip, background synthesis, priority), clean staging /
 *      zero cross-call contamination, and missing-ext fail-closed on a
 *      binding without the inline serialize exports.
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  INLINE_CORE_ADAPTER_ERROR,
  InlineCoreAdapterError,
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { serializeStyleEntries } from '../../src/air-vnode/style.mjs';

const EXT_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);

const extModule = new WebAssembly.Module(new Uint8Array(readFileSync(EXT_WASM_PATH)));
const extExports = new WebAssembly.Instance(extModule, {}).exports;
const extMemory = extExports.memory;
const extAdapter = createValueCoreAdapter({ exports: extExports, memory: extMemory });

// The style.mjs JS oracle is kernel-only now; bind it to its own wasm
// instance so oracle calls never reset the state of the adapter under test.
const oracleInlineExports = new WebAssembly.Instance(extModule, {}).exports;
const initialInlineProvider = getInlineCoreAdapterProvider();
before(() => {
  setInlineCoreAdapterProvider({ exports: oracleInlineExports, memory: oracleInlineExports.memory });
});
after(() => {
  setInlineCoreAdapterProvider(initialInlineProvider);
});

// Base-only binding: the unified core exports minus the 9 values-parse-ext
// functions and minus the inline serialize exports. Constructing an adapter
// from it still succeeds; ext methods must fail closed with MISSING_EXPORTS.
const VALUE_EXT_EXPORTS = [
  'air_style_value_parse_shadow_list',
  'air_style_value_parse_font_style',
  'air_style_value_parse_gradient',
  'air_style_value_parse_object_position',
  'air_style_value_parse_background_position',
  'air_style_value_parse_background_size',
  'air_style_value_parse_clip_path',
  'air_style_value_parse_animation_shorthand',
  'air_style_value_parse_transition_shorthand',
];
const INLINE_SERIALIZE_EXPORTS = [
  'air_style_inline_serialize_entries',
  'air_style_inline_serialize_result_ptr',
  'air_style_inline_serialize_result_len',
];
function withoutExports(source, names) {
  const copy = { memory: source.memory };
  for (const key of Object.keys(source)) {
    if (key === 'memory' || names.includes(key)) continue;
    copy[key] = source[key];
  }
  return copy;
}
const plainValueExports = withoutExports(extExports, VALUE_EXT_EXPORTS);
const plainInlineExports = withoutExports(extExports, INLINE_SERIALIZE_EXPORTS);

const LC = { parentFontSize: 16, rootFontSize: 16, viewport: { width: 1000, height: 800 } };

// ---------------------------------------------------------------------------
// Documented kernel record contracts (shape validators, not value oracles)
// ---------------------------------------------------------------------------

function isColorObject(value) {
  return Boolean(value) && typeof value === 'object'
    && ['r', 'g', 'b', 'a'].every((k) => typeof value[k] === 'number' && value[k] >= 0 && value[k] <= 1);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isClipLength(value) {
  if (!value || typeof value !== 'object') return false;
  if (value.type === 'keyword') return typeof value.value === 'string' && value.value.length > 0;
  if (value.type === 'offset') {
    return typeof value.keyword === 'string' && isClipLength(value.offset);
  }
  return value.type === 'length' && isFiniteNumber(value.value) && typeof value.unit === 'string';
}

const STRUCTURE_CHECKS = {
  parseShadowList: (out) => Array.isArray(out) && out.every((layer) => (
    isFiniteNumber(layer.offsetX) && isFiniteNumber(layer.offsetY)
    && isFiniteNumber(layer.blur) && layer.blur >= 0
    && isFiniteNumber(layer.spread) && isColorObject(layer.color)
    && typeof layer.inset === 'boolean'
  )),
  parseFontStyle: (out) => out === 'normal' || out === 'italic' || out === 'oblique',
  parseGradient: (out) => Boolean(out) && typeof out === 'object'
    && ['linear', 'radial', 'conic'].includes(out.type)
    && Array.isArray(out.stops) && out.stops.length >= 2
    && out.stops.every((stop) => isColorObject(stop.color)
      && (stop.position === null || (isFiniteNumber(stop.position) && stop.position >= 0 && stop.position <= 1))),
  parseObjectPosition: (out) => typeof out === 'string' && out.trim().length > 0,
  parseBackgroundPosition: (out) => typeof out === 'string'
    && out.split(',').every((layer) => layer.trim().length > 0),
  parseBackgroundSize: (out) => typeof out === 'string'
    && out.split(',').every((layer) => layer.trim().length > 0),
  parseClipPath: (out) => {
    if (!out || typeof out !== 'object') return false;
    if (out.type === 'polygon') {
      return typeof out.fillRule === 'string' && Array.isArray(out.points)
        && out.points.every((pt) => isClipLength(pt.x) && isClipLength(pt.y));
    }
    if (out.type === 'inset') {
      return ['top', 'right', 'bottom', 'left'].every((k) => isClipLength(out[k]))
        && (out.round === null
          || (Array.isArray(out.round.horizontal) && out.round.horizontal.every(isClipLength)
            && (out.round.vertical === null
              || (Array.isArray(out.round.vertical) && out.round.vertical.every(isClipLength)))));
    }
    if (out.type === 'circle') {
      return isClipLength(out.radius) && out.position
        && isClipLength(out.position.x) && isClipLength(out.position.y);
    }
    if (out.type === 'ellipse') {
      return isClipLength(out.radiusX) && isClipLength(out.radiusY) && out.position
        && isClipLength(out.position.x) && isClipLength(out.position.y);
    }
    return false;
  },
  parseAnimationShorthand: (out) => {
    const records = Array.isArray(out) ? out : [out];
    return records.every((rec) => Boolean(rec) && typeof rec === 'object'
      && (rec.name === null || typeof rec.name === 'string')
      && isFiniteNumber(rec.duration) && rec.duration >= 0
      && isFiniteNumber(rec.delay)
      && typeof rec.timingFunction === 'string'
      && (rec.iterationCount === 'infinite' || isFiniteNumber(rec.iterationCount))
      && typeof rec.direction === 'string' && typeof rec.fillMode === 'string'
      && typeof rec.playState === 'string');
  },
  parseTransitionShorthand: (out) => {
    const records = Array.isArray(out) ? out : [out];
    return records.every((rec) => Boolean(rec) && typeof rec === 'object'
      && typeof rec.property === 'string'
      && isFiniteNumber(rec.duration) && rec.duration >= 0
      && isFiniteNumber(rec.delay)
      && typeof rec.timingFunction === 'string');
  },
};

// Hand-verified CSS-spec literal goldens for representative inputs per method.
// None of these values is produced by calling the implementation under test:
// durations are seconds (1s -> 1), lengths resolve through lengthCtx
// (1em = parentFontSize, 1rem = rootFontSize, 1ch = 0.5em, 1vw/vh = viewport
// /100, % shadow blur against viewport width), and keyword/record shapes
// follow the CSS initial values (animation: ease, 1, normal, none, running;
// transition: ease; object-position: two-value normalization).
const LITERAL_GOLDENS = [
  ['parseShadowList', 'none', { lengthCtx: LC }, []],
  ['parseShadowList', 'inset 1px 2px 3px 4px rgba(0,0,0,.5)', { lengthCtx: LC }, [
    { offsetX: 1, offsetY: 2, blur: 3, spread: 4, color: { r: 0, g: 0, b: 0, a: 0.5 }, inset: true },
  ]],
  ['parseShadowList', '1px 2px 3px #00ff00, inset -1px -2px 0 5px red', { lengthCtx: LC }, [
    { offsetX: 1, offsetY: 2, blur: 3, spread: 0, color: { r: 0, g: 1, b: 0, a: 1 }, inset: false },
    { offsetX: -1, offsetY: -2, blur: 0, spread: 5, color: { r: 1, g: 0, b: 0, a: 1 }, inset: true },
  ]],
  ['parseShadowList', '1em 2rem 3ch', { lengthCtx: { parentFontSize: 20, rootFontSize: 32 } }, [
    { offsetX: 20, offsetY: 64, blur: 30, spread: 0, color: { r: 0, g: 0, b: 0, a: 1 }, inset: false },
  ]],
  ['parseShadowList', '1px 2px', { lengthCtx: LC }, [
    { offsetX: 1, offsetY: 2, blur: 0, spread: 0, color: { r: 0, g: 0, b: 0, a: 1 }, inset: false },
  ]],
  ['parseFontStyle', 'italic', undefined, 'italic'],
  ['parseFontStyle', 'normal', undefined, 'normal'],
  ['parseFontStyle', 'oblique 14deg', undefined, 'oblique'],
  ['parseFontStyle', 'OBLIQUE 30DEG', undefined, 'oblique'],
  ['parseFontStyle', 'Italic', undefined, 'italic'],
  ['parseGradient', 'linear-gradient(red, blue)', undefined, {
    type: 'linear',
    angle: null,
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: null },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: null },
    ],
  }],
  ['parseGradient', 'linear-gradient(to right, red, blue)', undefined, {
    type: 'linear',
    angle: 90,
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: null },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: null },
    ],
  }],
  ['parseGradient', 'linear-gradient(45deg, red, blue)', undefined, {
    type: 'linear',
    angle: 45,
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: null },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: null },
    ],
  }],
  ['parseGradient', 'radial-gradient(circle at 30% 40%, red 10%, rgba(0,255,0,.5) 50%, blue 100%)', undefined, {
    type: 'radial',
    descriptor: 'circle at 30% 40%',
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0.1 },
      { color: { r: 0, g: 1, b: 0, a: 0.5 }, position: 0.5 },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
    ],
  }],
  ['parseGradient', 'conic-gradient(from 90deg at 20% 30%, red, blue)', undefined, {
    type: 'conic',
    angle: 90,
    descriptor: 'at 20% 30%',
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: null },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: null },
    ],
  }],
  ['parseGradient', 'repeating-linear-gradient(red 10px, blue calc(10px + 5%))', undefined, {
    type: 'linear',
    repeating: true,
    angle: null,
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: null, length: { value: 10, unit: 'px' } },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: null, length: { value: 0, unit: 'calc', expression: 'calc(10px + 5%)' } },
    ],
  }],
  ['parseObjectPosition', 'left', undefined, 'left center'],
  ['parseObjectPosition', 'center top', undefined, 'center top'],
  ['parseObjectPosition', '10px 20%', undefined, '10px 20%'],
  ['parseObjectPosition', 'right bottom', undefined, 'right bottom'],
  ['parseObjectPosition', 'top left', undefined, 'left top'],
  ['parseBackgroundPosition', 'center', undefined, 'center center'],
  ['parseBackgroundPosition', 'left 10px, right 5%', undefined, 'left 10px, right 5%'],
  ['parseBackgroundPosition', 'left 10px top 20px', undefined, 'left 10px top 20px'],
  ['parseBackgroundPosition', 'left', undefined, 'left center'],
  ['parseBackgroundPosition', 'top', undefined, 'center top'],
  ['parseBackgroundSize', 'cover', undefined, 'cover'],
  ['parseBackgroundSize', '10px 20%', undefined, '10px 20%'],
  ['parseBackgroundSize', 'cover, 10px 20%, contain', undefined, 'cover, 10px 20%, contain'],
  ['parseBackgroundSize', '50%', undefined, '50%'],
  ['parseBackgroundSize', 'auto', undefined, 'auto'],
  ['parseClipPath', 'inset(10px)', undefined, {
    type: 'inset',
    top: { type: 'length', value: 10, unit: 'px' },
    right: { type: 'length', value: 10, unit: 'px' },
    bottom: { type: 'length', value: 10, unit: 'px' },
    left: { type: 'length', value: 10, unit: 'px' },
    round: null,
  }],
  ['parseClipPath', 'circle()', undefined, {
    type: 'circle',
    radius: { type: 'keyword', value: 'closest-side' },
    position: {
      x: { type: 'keyword', value: 'center' },
      y: { type: 'keyword', value: 'center' },
    },
  }],
  ['parseClipPath', 'polygon(0 0, 100% 0, 50% 100%)', undefined, {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [
      { x: { type: 'length', value: 0, unit: 'px' }, y: { type: 'length', value: 0, unit: 'px' } },
      { x: { type: 'length', value: 100, unit: '%' }, y: { type: 'length', value: 0, unit: 'px' } },
      { x: { type: 'length', value: 50, unit: '%' }, y: { type: 'length', value: 100, unit: '%' } },
    ],
  }],
  ['parseClipPath', 'circle(50% at 30% 40%)', undefined, {
    type: 'circle',
    radius: { type: 'length', value: 50, unit: '%' },
    position: {
      x: { type: 'length', value: 30, unit: '%' },
      y: { type: 'length', value: 40, unit: '%' },
    },
  }],
  ['parseClipPath', 'inset(10px 20px round 5px / 6px)', undefined, {
    type: 'inset',
    top: { type: 'length', value: 10, unit: 'px' },
    right: { type: 'length', value: 20, unit: 'px' },
    bottom: { type: 'length', value: 10, unit: 'px' },
    left: { type: 'length', value: 20, unit: 'px' },
    round: {
      horizontal: [
        { type: 'length', value: 5, unit: 'px' },
        { type: 'length', value: 5, unit: 'px' },
        { type: 'length', value: 5, unit: 'px' },
        { type: 'length', value: 5, unit: 'px' },
      ],
      vertical: [
        { type: 'length', value: 6, unit: 'px' },
        { type: 'length', value: 6, unit: 'px' },
        { type: 'length', value: 6, unit: 'px' },
        { type: 'length', value: 6, unit: 'px' },
      ],
    },
  }],
  ['parseClipPath', 'polygon(evenodd, 0 0, 100% 0, 50% 100%)', undefined, {
    type: 'polygon',
    fillRule: 'evenodd',
    points: [
      { x: { type: 'length', value: 0, unit: 'px' }, y: { type: 'length', value: 0, unit: 'px' } },
      { x: { type: 'length', value: 100, unit: '%' }, y: { type: 'length', value: 0, unit: 'px' } },
      { x: { type: 'length', value: 50, unit: '%' }, y: { type: 'length', value: 100, unit: '%' } },
    ],
  }],
  ['parseClipPath', 'ellipse(10px 20px at 30% 40%)', undefined, {
    type: 'ellipse',
    radiusX: { type: 'length', value: 10, unit: 'px' },
    radiusY: { type: 'length', value: 20, unit: 'px' },
    position: {
      x: { type: 'length', value: 30, unit: '%' },
      y: { type: 'length', value: 40, unit: '%' },
    },
  }],
  ['parseClipPath', 'padding-box circle(50%)', undefined, {
    type: 'circle',
    radius: { type: 'length', value: 50, unit: '%' },
    position: {
      x: { type: 'keyword', value: 'center' },
      y: { type: 'keyword', value: 'center' },
    },
  }],
  ['parseAnimationShorthand', 'fade', undefined, {
    name: 'fade', duration: 0, delay: 0, timingFunction: 'ease',
    iterationCount: 1, direction: 'normal', fillMode: 'none', playState: 'running',
  }],
  ['parseAnimationShorthand', '1s ease-in', undefined, {
    name: null, duration: 1, delay: 0, timingFunction: 'ease-in',
    iterationCount: 1, direction: 'normal', fillMode: 'none', playState: 'running',
  }],
  ['parseAnimationShorthand', 'fade 1s', undefined, {
    name: 'fade', duration: 1, delay: 0, timingFunction: 'ease',
    iterationCount: 1, direction: 'normal', fillMode: 'none', playState: 'running',
  }],
  ['parseAnimationShorthand', 'fade 1s ease-in 2s infinite alternate both paused', undefined, {
    name: 'fade', duration: 1, delay: 2, timingFunction: 'ease-in',
    iterationCount: 'infinite', direction: 'alternate', fillMode: 'both', playState: 'paused',
  }],
  ['parseAnimationShorthand', 'fade 1s, spin 2s linear infinite', undefined, [
    {
      name: 'fade', duration: 1, delay: 0, timingFunction: 'ease',
      iterationCount: 1, direction: 'normal', fillMode: 'none', playState: 'running',
    },
    {
      name: 'spin', duration: 2, delay: 0, timingFunction: 'linear',
      iterationCount: 'infinite', direction: 'normal', fillMode: 'none', playState: 'running',
    },
  ]],
  ['parseTransitionShorthand', 'opacity 0.2s', undefined, {
    property: 'opacity', duration: 0.2, delay: 0, timingFunction: 'ease',
  }],
  ['parseTransitionShorthand', 'all 0.5s', undefined, {
    property: 'all', duration: 0.5, delay: 0, timingFunction: 'ease',
  }],
  ['parseTransitionShorthand', 'opacity 0.2s ease-in 0.1s', undefined, {
    property: 'opacity', duration: 0.2, delay: 0.1, timingFunction: 'ease-in',
  }],
  ['parseTransitionShorthand', 'margin 2s, color 1s linear', undefined, [
    { property: 'margin', duration: 2, delay: 0, timingFunction: 'ease' },
    { property: 'color', duration: 1, delay: 0, timingFunction: 'linear' },
  ]],
];

// ---------------------------------------------------------------------------
// Case corpus: >=25 valid + >=10 invalid per method
// ---------------------------------------------------------------------------

const CASES = {
  parseShadowList: {
    opts: () => ({ lengthCtx: LC }),
    valid: [
      '0 0 2px red', 'none', '1px 2px', 'inset 1px 2px 3px 4px rgba(0,0,0,.5)',
      '1em 2rem 3px currentcolor', '1px 2px 3px #00ff00, inset -1px -2px 0 5px red',
      '2vw 3vh', '10% 20%', 'calc(10px + 5%) 2px', '0 0 0 0', '1px 1px',
      'inset 0 0 0 1px blue', '1rem 2px 3px red, 4px 5px 6px 7px #fff', '1ch 2px',
      '-1px -2px 3px rgba(255, 0, 0, 0.25)', '0 0 1px hsl(0, 100%, 50%)', '5px 5px 0 #0008',
      'inset 0 1px 0 rgba(255,255,255,.1)', '2px 4px 8px 2px rgb(10 20 30)',
      '0px 0px 0px 1px currentcolor', '1.5px 2.5px 3.5px 4.5px red',
      '0 0 2px red, 0 0 2px blue', '1px 1px 1px 1px inset black',
      '10px 20px 30px 40px transparent', 'calc(1px + 2px) calc(3px + 4px) red',
      '1em 1em 1em 1em red, 2em 2em blue', '0 0 0 0 rgba(0,0,0,0)',
      '1px 2px 3px 4px red, 5px 6px 7px 8px blue', '3px 3px 0 0 #fff', '0 1px 2px currentcolor',
    ],
    invalid: [
      '', '   ', 'red', '1px', 'inset inset 1px 2px', '1px 2px 3px 4px 5px', 'banana 1px',
      '1px 2px red blue', '1px 2px 3px red red', 'inset 1px', '1px 2px auto', '1px 2px none',
      '1px 2px 3px 4px 5px 6px', '1px 2px red, banana',
    ],
  },
  parseFontStyle: {
    valid: [
      'normal', 'italic', 'oblique', 'oblique 14deg', 'oblique 0.5turn', 'OBLIQUE 30DEG', 'Normal',
      'oblique -10deg', 'oblique 14grad', 'oblique 1rad', 'ITALIC', 'Italic', 'oblique 45DEG',
      'oblique 100grad', 'oblique 1.5turn', 'oblique +10deg', 'oblique 0deg', 'oblique 360deg',
      'oblique -0.25turn', 'oblique 3.14rad', '  italic  ', '  oblique   20deg ', 'NORMAL',
      'oBlIqUe 10DeG', 'oblique 0.25turn', 'oblique -45deg', 'oblique 200grad',
    ],
    invalid: [
      '', 'bogus', 'normal italic', 'oblique 14', 'oblique 14deg extra', 'bold', 'initial',
      'inherit', 'oblique 14px', 'normal normal', 'italic oblique', 'oblique deg',
      'oblique 14 deg', 'normal 10deg', 'oblique 14deg 2',
    ],
  },
  parseGradient: {
    valid: [
      'linear-gradient(45deg, red, blue)', 'linear-gradient(to right, red, blue)', 'linear-gradient(red, blue)',
      'radial-gradient(circle at 30% 40%, red 10%, rgba(0,255,0,.5) 50%, blue 100%)',
      'conic-gradient(from 90deg at 20% 30%, red, blue)',
      'repeating-linear-gradient(red 10px, blue calc(10px + 5%))',
      'linear-gradient(red 0%, blue 50%)', 'repeating-radial-gradient(circle, red, blue)',
      'linear-gradient(to bottom left, #fff, #000)', 'conic-gradient(red 0deg, blue 90deg)',
      'radial-gradient(red, blue)', 'linear-gradient(90deg, red 10%, blue 20%)',
      '-webkit-linear-gradient(red, blue)', 'repeating-conic-gradient(red, blue 30deg)',
      '-moz-radial-gradient(circle, red, blue)', '-ms-linear-gradient(to top, red, blue)',
      'linear-gradient(to top, red, blue)', 'linear-gradient(to left, red, blue)',
      'linear-gradient(to top right, red, blue)', 'linear-gradient(to bottom right, red, blue)',
      'linear-gradient(to bottom left, red, blue)', 'linear-gradient(to top left, red, blue)',
      'linear-gradient(0.25turn, red, blue)', 'linear-gradient(100grad, red, blue)',
      'linear-gradient(3.14rad, red, blue)', 'linear-gradient(red 10%, green 20%, blue 30%, yellow 40%)',
      'radial-gradient(ellipse at center, red, blue)',
      'radial-gradient(circle closest-side at 50% 50%, red, blue)',
      'radial-gradient(farthest-corner at 10px 20px, red, blue)', 'conic-gradient(at 50% 50%, red, blue)',
      'conic-gradient(from 0.5turn, red, blue)', 'repeating-linear-gradient(45deg, red 0, blue 10px)',
      'linear-gradient(red 0, blue 100%)', 'linear-gradient(red, blue 50%, green)',
      'linear-gradient(rgb(255 0 0), blue)', 'linear-gradient(red 1em, blue 2rem)',
      'linear-gradient(red 10vh, blue 5vw)', 'linear-gradient(red 5ch, blue 2px)',
      'radial-gradient(circle, red 0%, blue 100%)', 'conic-gradient(red 90deg, blue 180deg)',
      'conic-gradient(red 0.25turn, blue 0.5turn)', 'linear-gradient(currentcolor, red)',
      'repeating-radial-gradient(red, blue 10px)', 'linear-gradient(red, blue, green, yellow, purple)',
      'linear-gradient(red 10% 20%, blue)', 'radial-gradient(circle at, red, blue)',
    ],
    invalid: [
      '', 'linear-gradient(45deg, red)', 'linear-gradient(45deg, red, blue', 'linear-gradient(rad, red)',
      'banana(red,blue)', 'linear-gradient()', 'linear-gradient(45deg)', 'linear-gradient(red)',
      'linear-gradient(45deg, red banana, blue)', 'linear-gradient(to diagonal, red, blue)',
      'conic-gradient(from 90, red, blue)',
      'linear-gradient(45deg red, blue)', 'linear-gradient(45deg, red, blue) extra',
      'linear-gradient(45deg, red 10px 20px 30px, blue)',
    ],
  },
  parseObjectPosition: {
    valid: [
      'left', 'right', 'top', 'bottom', 'center', 'left 10px', '10px 20%', 'center top',
      '5em calc(10px + 1vw)', 'right bottom', '0 0', '50% 50%', 'center center', '10px center',
      'bottom left', 'left top', '1rem 2px', 'top left', 'top right', 'bottom right', 'right top',
      'left bottom', '10px top', 'center left', '50% top', '2vw 3vh', '1ch 2ch',
      'calc(50% - 10px) center', '-10px -20px', 'right 50%', 'center 10px',
      'left center', 'right center', 'top center', 'bottom center',
    ],
    invalid: [
      '', 'none', 'left 10px top', '10px 10px 10px', 'bogus', '10px 10px 10px 10px', 'auto auto',
      'left left', 'top top', 'left right', '10px 20px 30px', 'none 10px', '10px none', 'auto 10px',
      'bottom 10%',
    ],
  },
  parseBackgroundPosition: {
    valid: [
      'center', 'left top', 'left 10px, right 5%', 'left 10px top 20px', 'center center',
      '10% 20%, 30% 40%', '0 0', 'right bottom', 'top', 'bottom', 'right', 'left',
      '10px', '50%', 'right 10px bottom 20px', 'center top', 'left center', '10px center',
      'center 10px', 'top center', 'bottom right', '1em 2rem', '2vw 3vh', 'calc(10px + 5%) 20%',
      'left 0 top 0', 'right 0 bottom 0', '0% 0%, 100% 100%', 'center, left top',
      '10px 20px, 30px 40px, 50px 60px',
    ],
    invalid: [
      '', 'none', 'bogus', 'left left', '10px 10px 10px 10px 10px', 'top bottom',
      'left 10px top 20px 30px', 'center center center center center', 'left 10px, bogus',
      'left 10px 20px 30px 40px', 'auto auto', 'right right', 'left 10px 20px',
    ],
  },
  parseBackgroundSize: {
    valid: [
      'cover', 'contain', 'auto', '10px', '10px 20%', 'cover, 10px 20%', 'auto 5em', '50% 50%',
      'contain, cover', 'auto auto', '1rem 2px', '10px auto', 'auto 10px', '100% 100%', '50% auto',
      'auto 50%', '2em 3em', '1vw 1vh', '10px, 20px', 'cover, contain', 'auto, auto', '0 0',
      '100% auto', 'calc(10px + 5%) 20%', '10px calc(100% - 20px)', '1ch 2ch',
      'cover, 10px 20%, contain', '50%', '0 auto', 'auto 0',
    ],
    invalid: [
      '', 'none', 'cover 10px', '10px 20px 30px', 'bogus', 'auto 10px 20px', 'contain contain',
      'cover cover', 'auto auto auto', '10px, ', '10px 20px 30px 40px', '10px contain',
    ],
  },
  parseClipPath: {
    valid: [
      'polygon(0 0, 100% 0, 50% 100%)', 'polygon(evenodd, 0 0, 100% 0, 50% 100%)',
      'polygon(nonzero, 0 0, 100% 0, 50% 100%)', 'inset(10px 20px)', 'inset(10px)',
      'inset(10px 20px 30px)', 'inset(10px 20px 30px 40px)', 'inset(10px 20px round 5px / 6px)',
      'inset(10px round 5px 6px 7px 8px)', 'inset(0 round 1px 2px / 3px 4px)',
      'circle(50% at 30% 40%)', 'circle()', 'circle(closest-side at center)',
      'circle(farthest-side at left top)', 'circle(closest-corner at right bottom)',
      'circle(farthest-corner at 10px 20px)', 'circle(10px at 50% 50%)', 'circle(2em)',
      'ellipse(closest-side farthest-side at left 10px top 20px)', 'ellipse()',
      'ellipse(10px 20px at 30% 40%)', 'ellipse(10% 20%)', 'padding-box', 'border-box inset(0)',
      'inset(0) content-box', 'content-box', 'margin-box', 'view-box', 'fill-box', 'stroke-box',
      'circle(calc(10px + 2vw) at center)', 'polygon(calc(10px + 1%) 0, 100% 0, 50% 100%)',
      'inset(calc(10px + 2%) 20px)', 'polygon(0 0, 50% 0, 50% 50%, 0 50%)', 'circle(10px)',
      'inset(0 0 0 0 round 1px)', 'circle(at left 10px top 20px)', 'inset(0 round 5px)',
      'ellipse(20px 10px at center)', 'polygon(0 0, 100% 0, 100% 100%, 0 100%)',
      'padding-box circle(50%)', 'circle(50%) padding-box', 'inset(0) border-box', 'border-box',
      'polygon(evenodd, 0 0, 100% 0, 50% 100%, 0 100%)',
    ],
    invalid: [
      '', 'none', 'xywh(0 0 10px 10px)', 'rect(0 0 10px 10px)', 'polygon(0 0, 10px 10px)',
      'inset(1px 2px 3px 4px 5px)', 'url(x.svg)', 'bogus', 'polygon()', 'inset()',
      'circle(10px 20px)', 'ellipse(10px)', 'ellipse(10px 20px 30px)', 'inset(round 1px)',
      'circle(50% at)', 'polygon(0 0, 100% 0)', 'circle(-10px)', 'inset(0) inset(0)',
    ],
  },
  parseAnimationShorthand: {
    valid: [
      '1s', 'fade 1s', 'fade 1s ease-in 2s infinite alternate both paused',
      'fade 1s, spin 2s linear infinite', 'slide 2s steps(4, end)', 'none 1s',
      'fade 1s cubic-bezier(0.1, 0.2, 0.3, 0.4)', '200ms', '1s 2s', 'a 1s, b 2s, c 3s',
      'fade 1s reverse forwards', 'fade 1s both', 'fade 1s running', 'fade 1s paused',
      'fade 1s 3', 'fade 1s infinite', 'fade 1s 2.5', 'fade 1s 0.5', 'fade 1s linear',
      'fade 1s ease', 'fade 1s ease-out', 'fade 1s ease-in-out', 'fade 1s step-start',
      'fade 1s step-end', 'fade 1s alternate', 'fade 1s alternate-reverse', 'fade 1s normal',
      'fade 1s backwards', 'fade 1s forwards', 'fade 1s none',
      'fade 1s steps(2, jump-start)', 'fade 1s steps(4)', 'fade 1s cubic-bezier(0, 0, 1, 1)',
      'none', 'fade 1.5s ease-in 0.5s 2 reverse both running', 'a 0.3s linear, b 0.4s ease',
      'fade 0s', 'fade 1s 2', 'fade 1s 1.5', 'fade 1s -0.5s',
    ],
    invalid: [
      '', 'bogus 1s 2s 3s 4s', 'fade -1s', 'fade 1s linear ease', 'fade 1s 1s 1s', '1s 2s 3s',
      'fade 1x', 'fade 1s normal reverse', 'fade 1s infinite infinite', 'fade 1s 2 3',
      'fade 1s paused running', 'fade 1s, ', 'fade 1s,, spin 1s', 'fade 1s none none',
      'fade 1s running paused', 'fade 1s 100ms 50ms',
    ],
  },
  parseTransitionShorthand: {
    valid: [
      'opacity 0.2s ease-in 0.1s', 'all 1s', 'margin 2s, color 1s linear', 'none 1s', 'all',
      'width 100ms', 'color 1s cubic-bezier(0.1, 0.2, 0.3, 0.4)', 'opacity 1s steps(4, end)',
      'background-color 1s ease', '--custom 1s', 'margin 2s linear, color 1s ease-in 0.5s',
      'opacity 1s ease-out', 'opacity 1s ease-in-out', 'opacity 1s step-start',
      'opacity 1s step-end', 'opacity 1s 0.1s', 'opacity 0.1s 0.2s', 'opacity 1s -0.5s', 'none',
      'all 0s', 'transform 1s ease 0s', 'opacity 1s, width 2s, height 3s',
      'opacity 1s ease, margin 2s linear 0.5s', 'color 0.3s cubic-bezier(0, 0, 1, 1)',
      'width 1s steps(2)', 'height 1s steps(2, jump-end)', 'top 1s linear',
      'left 1s ease-in 100ms', 'opacity 1s ease', 'margin 1s, padding 1s, border 1s',
      'all 1s ease-in-out 0.5s', 'none 0.5s', '--my-prop 1s ease', 'opacity 1s linear 0.25s',
    ],
    invalid: [
      '', 'opacity -1s', 'opacity 1s linear ease', 'opacity 1s 1s 1s', '1x', 'a b 1s',
      'opacity 1s ease ease', '1s 2s 3s', 'opacity 1s, ', 'opacity 1s,, width 1s',
      'opacity 1s 2s 3s', 'opacity 1s ease-in 1s 2s', 'opacity 1x', 'opacity 1s paused',
      'opacity 1s infinite', 'opacity 1s none',
    ],
  },
};

const METHOD_NAMES = Object.keys(CASES);

function assertTypedValueError(fn, code, label) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ValueCoreAdapterError, `${label}: expected ValueCoreAdapterError, got ${caught && caught.name}`);
  assert.equal(caught.code, code, `${label}: error code`);
  return caught;
}

/** Normalize numbers to f32 tolerance (5 decimals) for structural comparison. */
function normalizeForCompare(value) {
  if (typeof value === 'number') return Math.round(value * 1e5) / 1e5;
  if (Array.isArray(value)) return value.map(normalizeForCompare);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = normalizeForCompare(value[key]);
    return out;
  }
  return value;
}

/** Structural deep equality with f32 number tolerance (5 decimals). */
function assertDeepClose(actual, expected, label) {
  assert.deepEqual(
    normalizeForCompare(actual),
    normalizeForCompare(expected),
    label,
  );
}

// ---------------------------------------------------------------------------
// 2. Corpus: >=25 valid + >=10 invalid per method (316 valid + 133 invalid)
// ---------------------------------------------------------------------------

test('M542 corpus: 9 value methods parse >=25 valid inputs each to the documented record shape', () => {
  let validChecked = 0;
  for (const name of METHOD_NAMES) {
    const spec = CASES[name];
    const check = STRUCTURE_CHECKS[name];
    const opts = spec.opts ? spec.opts() : undefined;
    assert.ok(spec.valid.length >= 25, `${name}: >=25 valid cases`);
    assert.ok(spec.invalid.length >= 10, `${name}: >=10 invalid cases`);
    assert.equal(typeof check, 'function', `${name}: structure check exists`);
    for (const input of spec.valid) {
      const actual = extAdapter[name](input, opts);
      assert.notEqual(actual, null, `${name}: must parse ${JSON.stringify(input)}`);
      assert.ok(check(actual), `${name}(${JSON.stringify(input)}): record shape ${JSON.stringify(actual)}`);
      validChecked += 1;
    }
  }
  assert.ok(validChecked >= 9 * 25, `valid checked ${validChecked}`);
  assert.equal(validChecked, 316);
});

test('M542 corpus: 9 value methods reject 133 invalid inputs fail-closed to null', () => {
  let invalidChecked = 0;
  for (const name of METHOD_NAMES) {
    const spec = CASES[name];
    const opts = spec.opts ? spec.opts() : undefined;
    for (const input of spec.invalid) {
      const actual = extAdapter[name](input, opts);
      assert.equal(actual, null, `${name}: must reject ${JSON.stringify(input)}`);
      invalidChecked += 1;
    }
  }
  assert.ok(invalidChecked >= 9 * 10, `invalid checked ${invalidChecked}`);
  assert.equal(invalidChecked, 133);
});

test('M542 goldens: hand-verified CSS-spec literal expectations per ext method', () => {
  const seen = new Set();
  for (const [name, input, options, expected] of LITERAL_GOLDENS) {
    const actual = extAdapter[name](input, options);
    assertDeepClose(actual, expected, `${name}(${JSON.stringify(input)})`);
    seen.add(name);
  }
  for (const name of METHOD_NAMES) {
    assert.ok(seen.has(name), `${name}: has at least one literal golden`);
  }
  // Geometry-box prefixes stamp a non-enumerable `refBox` on the clip record;
  // plain shapes carry no refBox field.
  const boxed = extAdapter.parseClipPath('padding-box circle(50%)');
  assert.equal(boxed.refBox, 'padding-box', 'clip-path refBox value');
  assert.equal(Object.prototype.propertyIsEnumerable.call(boxed, 'refBox'), false, 'refBox is non-enumerable');
  assert.equal(JSON.stringify(boxed).includes('refBox'), false, 'serializers see the classic record');
  assert.equal(extAdapter.parseClipPath('circle(50%)').refBox, undefined, 'no refBox without a geometry box');
});

// ---------------------------------------------------------------------------
// 3. Options: currentColor, lengthCtx absence/negative, strict
// ---------------------------------------------------------------------------

test('M542 options: currentColor object flows into shadow list and gradient stops', () => {
  const cc = { r: 0.1, g: 0.2, b: 0.3, a: 0.4 };
  const shadow = extAdapter.parseShadowList('1px 2px currentcolor', { currentColor: cc, lengthCtx: LC });
  assertDeepClose(shadow, [{
    offsetX: 1, offsetY: 2, blur: 0, spread: 0,
    color: { r: 0.1, g: 0.2, b: 0.3, a: 0.4 }, inset: false,
  }], 'shadow currentcolor');
  const grad = extAdapter.parseGradient('linear-gradient(red, currentcolor)', { currentColor: cc });
  assertDeepClose(grad, {
    type: 'linear',
    angle: null,
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: null },
      { color: { r: 0.1, g: 0.2, b: 0.3, a: 0.4 }, position: null },
    ],
  }, 'gradient currentcolor');
});

test('M542 options: shadow non-px lengths without lengthCtx fail closed to null', () => {
  for (const input of ['1em 2rem', '1vw 2vh', '10% 20%', 'calc(1px + 2px) 3px']) {
    assert.equal(extAdapter.parseShadowList(input), null, `null without lengthCtx for ${input}`);
    assert.equal(extAdapter.parseShadowList(input, {}), null, `null for empty opts ${input}`);
  }
  // px-only input parses without a lengthCtx (defaults: black opaque color).
  assertDeepClose(extAdapter.parseShadowList('1px 2px 3px red'), [{
    offsetX: 1, offsetY: 2, blur: 3, spread: 0,
    color: { r: 1, g: 0, b: 0, a: 1 }, inset: false,
  }], 'px-only no ctx');
  // With a lengthCtx the non-px lengths resolve per CSS Values 4:
  // 1em = parentFontSize, 1rem = rootFontSize, 1ch = 0.5em (default 8px at
  // 16px), 1vw/vh = viewport/100, % shadow blur against viewport width, and
  // negative font-size contexts fall back to the 16px default.
  for (const [ctx, input, expected] of [
    [{ parentFontSize: 20, rootFontSize: 32 }, '1em 2rem 3ch', { offsetX: 20, offsetY: 64, blur: 30 }],
    [{ viewport: { width: 1000 } }, '1vw 2vh 10%', { offsetX: 10, offsetY: 0, blur: 100 }],
    [{ viewport: { width: 1000, height: 500 } }, 'calc(100vw) 10%', { offsetX: 1000, offsetY: 100, blur: 0 }],
    [{ parentFontSize: 0 }, '1em 2px', { offsetX: 0, offsetY: 2, blur: 0 }],
    [{ rootFontSize: -5 }, '1rem 2px', { offsetX: 16, offsetY: 2, blur: 0 }],
    [{ viewport: { width: 0, height: 0 } }, '1vw 2vh', { offsetX: 0, offsetY: 0, blur: 0 }],
  ]) {
    const layer = extAdapter.parseShadowList(input, { lengthCtx: ctx });
    assert.ok(layer && layer.length === 1, `shadow ctx ${JSON.stringify(ctx)} ${input}: one layer`);
    assert.deepEqual(
      { offsetX: layer[0].offsetX, offsetY: layer[0].offsetY, blur: layer[0].blur },
      expected,
      `shadow ctx ${JSON.stringify(ctx)} ${input}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 1. Surface / method presence
// ---------------------------------------------------------------------------

test('M542 value adapter: ext methods exist on the adapter instance and module named exports are unchanged', () => {
  const expected = [
    'parseLength', 'parseColor', 'parseFilterList', 'parseTransform',
    'parseShadowList', 'parseFontStyle', 'parseGradient', 'parseObjectPosition',
    'parseBackgroundPosition', 'parseBackgroundSize', 'parseClipPath',
    'parseAnimationShorthand', 'parseTransitionShorthand',
  ];
  for (const name of expected) {
    assert.equal(typeof extAdapter[name], 'function', `adapter.${name}`);
  }
  assert.equal(Object.isFrozen(extAdapter), true);
  // The 9 ext methods are feature-detected on the unified core wasm.
  for (const name of [
    'air_style_value_parse_shadow_list', 'air_style_value_parse_font_style',
    'air_style_value_parse_gradient', 'air_style_value_parse_object_position',
    'air_style_value_parse_background_position', 'air_style_value_parse_background_size',
    'air_style_value_parse_clip_path', 'air_style_value_parse_animation_shorthand',
    'air_style_value_parse_transition_shorthand',
  ]) {
    assert.equal(typeof extExports[name], 'function', `wasm exports ${name}`);
  }
});


test('M542 options: strict mode turns status 1/2 into typed errors', () => {
  assertTypedValueError(
    () => extAdapter.parseShadowList('   ', { lengthCtx: LC, strict: true }),
    VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY,
    'shadow strict empty',
  );
  assertTypedValueError(
    () => extAdapter.parseFontStyle('bogus', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
    'font-style strict invalid',
  );
  assertTypedValueError(
    () => extAdapter.parseClipPath('none', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
    'clip-path strict invalid',
  );
  assertTypedValueError(
    () => extAdapter.parseShadowList('1em 2px', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
    'shadow strict no lengthCtx non-px',
  );
  // Non-string input fails closed as INPUT_INVALID for every new method.
  for (const name of METHOD_NAMES) {
    assertTypedValueError(
      () => extAdapter[name](42),
      VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
      `${name} non-string input`,
    );
  }
});

test('M542 options: unsupported shadow lengthCtx extensions fail closed with INVALID_OPTIONS', () => {
  for (const bad of [
    { lengthCtx: { chAdvancePx: 8 } },
    { lengthCtx: { chPx: 8 } },
    { lengthCtx: { font: { chAdvancePx: 8 } } },
    { lengthCtx: { percentBase: 500, viewport: { width: 1000, height: 800 } } },
    { lengthCtx: { viewport: { width: -1, height: 0 } } },
    { lengthCtx: { viewport: { width: 1000, safeAreaInsetTop: 10 } } },
    { lengthCtx: 5 },
    { currentColor: 'red' },
  ]) {
    assertTypedValueError(
      () => extAdapter.parseShadowList('1px 2px red', bad),
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      `shadow bad options ${JSON.stringify(bad)}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 4. Limit status 4 and bad UTF-8 status 3 -> typed errors
// ---------------------------------------------------------------------------

test('M542 limit: status 4 (33+ gradient stops, 257 shadows/positions, 65 clip points) throws LIMIT_EXCEEDED', () => {
  const manyShadows = Array.from({ length: 257 }, () => '0 0 1px red').join(', ');
  assertTypedValueError(
    () => extAdapter.parseShadowList(manyShadows, { lengthCtx: LC }),
    VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED,
    'shadow 257 layers',
  );
  const stops33 = `linear-gradient(${Array.from({ length: 33 }, (_, i) => `red ${i}%`).join(', ')})`;
  assertTypedValueError(
    () => extAdapter.parseGradient(stops33),
    VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED,
    'gradient 33 stops',
  );
  const pts4097 = `polygon(${Array.from({ length: 4097 }, (_, i) => `${i}px ${i}px`).join(', ')})`;
  assertTypedValueError(
    () => extAdapter.parseClipPath(pts4097),
    VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED,
    'clip 4097 points',
  );
  const pos257 = Array.from({ length: 257 }, () => 'left top').join(', ');
  assertTypedValueError(
    () => extAdapter.parseBackgroundPosition(pos257),
    VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED,
    'bg-position 257 layers',
  );
  const size257 = Array.from({ length: 257 }, () => '10px').join(', ');
  assertTypedValueError(
    () => extAdapter.parseBackgroundSize(size257),
    VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED,
    'bg-size 257 layers',
  );
  const anim257 = Array.from({ length: 257 }, () => 'fade 1s').join(', ');
  assertTypedValueError(
    () => extAdapter.parseAnimationShorthand(anim257),
    VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED,
    'animation 257 records',
  );
  const trans257 = Array.from({ length: 257 }, () => 'opacity 1s').join(', ');
  assertTypedValueError(
    () => extAdapter.parseTransitionShorthand(trans257),
    VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED,
    'transition 257 records',
  );
  // The typed error carries the kernel status and export name.
  const err = assertTypedValueError(
    () => extAdapter.parseGradient(stops33),
    VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED,
    'gradient 33 stops detail',
  );
  assert.equal(err.status, 4);
  assert.equal(err.kernelStatus, 4);
});

test('M542 bad UTF-8: status 3 maps to BAD_UTF8 on an ext method', () => {
  // Stage invalid UTF-8 bytes directly through the staging exports and invoke
  // the ext export: the adapter's own staging encodes valid UTF-8, so this
  // proves the status mapping via a wrapped export that returns 3.
  const wrapped = { memory: extMemory };
  for (const key of Object.keys(extExports)) {
    if (key === 'memory') continue;
    wrapped[key] = (...args) => extExports[key](...args);
  }
  wrapped.air_style_value_parse_font_style = () => 3;
  wrapped.air_style_value_error_code = () => 3;
  const adapter = createValueCoreAdapter({ exports: wrapped, memory: extMemory });
  assertTypedValueError(
    () => adapter.parseFontStyle('italic'),
    VALUE_CORE_ADAPTER_ERROR.BAD_UTF8,
    'wrapped bad utf8',
  );
});

// ---------------------------------------------------------------------------
// 5. Missing-ext fail-closed on a base-only values binding
// ---------------------------------------------------------------------------

test('M542 missing-ext: base-only values binding still constructs; ext calls throw MISSING_EXPORTS', () => {
  const adapter = createValueCoreAdapter({ exports: plainValueExports, memory: plainValueExports.memory });
  // Base methods still work on the plain binding.
  assert.deepEqual(adapter.parseLength('12.5px'), { value: 12.5, unit: 'px' });
  // Every ext method fails closed with typed MISSING_EXPORTS (never JS fallback).
  for (const name of METHOD_NAMES) {
    assertTypedValueError(
      () => adapter[name](name === 'parseShadowList' ? '0 0 2px red' : 'red'),
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      `${name} missing ext export`,
    );
  }
  const err = assertTypedValueError(
    () => adapter.parseShadowList('0 0 2px red', { lengthCtx: LC }),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'shadow missing ext export detail',
  );
  assert.equal(err.exportName, 'air_style_value_parse_shadow_list');
  assert.equal(err.missing[0], 'air_style_value_parse_shadow_list');
});

test('M542 missing-ext: ext export getter that throws fails closed as MISSING_EXPORTS', () => {
  const hostile = { memory: extMemory };
  for (const key of Object.keys(extExports)) {
    if (key === 'memory') continue;
    if (key === 'air_style_value_parse_gradient') {
      Object.defineProperty(hostile, key, {
        enumerable: true,
        get() { throw new Error('boom'); },
      });
    } else {
      hostile[key] = (...args) => extExports[key](...args);
    }
  }
  const adapter = createValueCoreAdapter({ exports: hostile, memory: extMemory });
  assertTypedValueError(
    () => adapter.parseGradient('linear-gradient(red, blue)'),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'throwing ext getter',
  );
});

// ---------------------------------------------------------------------------
// 6. Memory safety: fresh memory.buffer after grow; copied JS values
// ---------------------------------------------------------------------------

test('M542 memory safety: ext results are copied JS values and survive mutated wasm memory', () => {
  const layers = extAdapter.parseShadowList('inset 1px 2px 3px 4px rgba(0,0,0,.5)', { lengthCtx: LC });
  assert.equal(Array.isArray(layers), true);
  assert.equal(ArrayBuffer.isView(layers), false);
  assert.equal(Object.getPrototypeOf(layers[0]), Object.prototype);
  assert.equal(Object.getPrototypeOf(layers[0].color), Object.prototype);
  const shape = extAdapter.parseClipPath('circle(50% at 30% 40%)');
  assert.equal(ArrayBuffer.isView(shape), false);
  const grad = extAdapter.parseGradient('linear-gradient(red, blue)');
  const records = extAdapter.parseAnimationShorthand('fade 1s ease-in');
  const text = extAdapter.parseObjectPosition('left 10px');
  // Mutate the first 64 bytes of wasm memory: the returned copies stay intact.
  new Uint8Array(extMemory.buffer).fill(0x41, 0, 64);
  assert.equal(layers[0].inset, true);
  assert.equal(shape.type, 'circle');
  assert.equal(grad.type, 'linear');
  assert.equal(records.name, 'fade');
  assert.equal(text, 'left 10px');
});

test('M542 memory safety: adapter re-reads memory.buffer after in-call memory.grow', () => {
  const growing = { memory: extMemory };
  for (const key of Object.keys(extExports)) {
    if (key === 'memory') continue;
    growing[key] = (...args) => extExports[key](...args);
  }
  growing.air_style_value_parse_gradient = (...args) => {
    const status = extExports.air_style_value_parse_gradient(...args) >>> 0;
    extMemory.grow(1);
    return status;
  };
  growing.air_style_value_parse_clip_path = (...args) => {
    const status = extExports.air_style_value_parse_clip_path(...args) >>> 0;
    extMemory.grow(1);
    return status;
  };
  const adapter = createValueCoreAdapter({ exports: growing, memory: extMemory });
  const grad = adapter.parseGradient('radial-gradient(circle at 30% 40%, red, blue)');
  assert.equal(grad.type, 'radial');
  assert.equal(grad.descriptor, 'circle at 30% 40%');
  const clip = adapter.parseClipPath('inset(10px round 5px)');
  assert.equal(clip.type, 'inset');
  assert.equal(clip.round.horizontal[0].value, 5);
  // Subsequent normal call still works after the grow.
  assert.equal(adapter.parseFontStyle('italic'), 'italic');
});

// ---------------------------------------------------------------------------
// 7. Inline adapter serializeEntries
// ---------------------------------------------------------------------------

test('M542 inline serializeEntries: round-trip, oracle parity, priority and background synthesis', () => {
  const adapter = createInlineCoreAdapter({ exports: extExports, memory: extMemory });
  assert.equal(typeof adapter.serializeEntries, 'function');

  // Empty state serializes to ''.
  assert.equal(adapter.serializeEntries(), '');

  const triples = adapter.parseCssText('margin: 4px 8px; color: red');
  const text = adapter.serializeEntries();
  assert.equal(text, 'margin-top: 4px; margin-right: 8px; margin-bottom: 4px; margin-left: 8px; color: red');
  assert.equal(adapter.serializeEntries(), text, 'serialize twice identical');
  assert.deepEqual(adapter.parseCssText(text), triples, 'serialize -> parseCssText round-trip');

  // Explicit triples: stage, serialize, compare against style.mjs oracle.
  const triplesA = [['marginTop', '4px', ''], ['color', 'red', '']];
  const triplesB = [['color', 'red', ''], ['marginTop', '4px', '']];
  const textA = adapter.serializeEntries(triplesA);
  const textB = adapter.serializeEntries(triplesB);
  assert.equal(textA, serializeStyleEntries(triplesA));
  assert.equal(textB, serializeStyleEntries(triplesB));
  assert.notEqual(textA, textB, 'order preserved');
  assert.equal(adapter.serializeEntries(triplesA), textA, 'repeated staging identical');
  assert.equal(adapter.serializeEntries([]), '', 'empty triples clears state');

  // Background shorthand synthesis (9 longhands with one priority).
  const bgTriples = [
    ['backgroundImage', 'url(a.png)'], ['backgroundPositionX', '0%'], ['backgroundPositionY', '0%'],
    ['backgroundSize', 'auto'], ['backgroundRepeat', 'repeat'], ['backgroundAttachment', 'scroll'],
    ['backgroundOrigin', 'border-box'], ['backgroundClip', 'border-box'], ['backgroundColor', 'transparent'],
  ];
  assert.equal(adapter.serializeEntries(bgTriples), serializeStyleEntries(bgTriples));
  assert.equal(adapter.serializeEntries(bgTriples), 'background: url(a.png)');

  // Priority normalized; shorthand triples are expanded by the kernel (same
  // expansion as style.mjs bound `_replaceEntries` via expandNewProperty).
  assert.equal(adapter.serializeEntries([['color', 'red', 'important']]), 'color: red !important');
  assert.equal(adapter.serializeEntries([['color', 'red', 'IMPORTANT']]), 'color: red !important');
  assert.equal(
    adapter.serializeEntries([['margin', '1px 2px', '']]),
    'margin-top: 1px; margin-right: 2px; margin-bottom: 1px; margin-left: 2px',
  );
  // Invalid declarations are dropped by the kernel rather than serialized.
  assert.equal(adapter.serializeEntries([['width', 'bad-value', ''], ['color', 'red', '']]), 'color: red');
});

test('M542 inline serializeEntries: zero cross-call contamination between staged entry sets', () => {
  const adapter = createInlineCoreAdapter({ exports: extExports, memory: extMemory });
  const a = adapter.serializeEntries([['color', 'red', ''], ['width', '10px', '']]);
  const b = adapter.serializeEntries([['height', '20px', '']]);
  assert.equal(a, 'color: red; width: 10px');
  assert.equal(b, 'height: 20px');
  assert.equal(a.includes('height'), false, 'A must not contain B entries');
  assert.equal(b.includes('color'), false, 'B must not contain A entries');
  // parseCssText state then serializeEntries() with no arg uses only that state.
  adapter.parseCssText('padding: 1px');
  assert.equal(adapter.serializeEntries(), 'padding-top: 1px; padding-right: 1px; padding-bottom: 1px; padding-left: 1px');
  // Staging after a parse replaces it completely.
  assert.equal(adapter.serializeEntries([['top', '0', '']]), 'top: 0');
  assert.equal(adapter.serializeEntries(), 'top: 0', 'no-arg serializes last staged state');
});

test('M542 inline serializeEntries: missing ext exports fail closed and bad input throws INVALID_INPUT', () => {
  const plain = createInlineCoreAdapter({ exports: plainInlineExports, memory: plainInlineExports.memory });
  assert.equal(typeof plain.serializeEntries, 'function', 'method exists on plain binding');
  assert.deepEqual(plain.parseCssText('color: red'), [['color', 'red', '']]);
  assert.throws(
    () => plain.serializeEntries(),
    (err) => {
      assert.ok(err instanceof InlineCoreAdapterError);
      assert.equal(err.code, INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS);
      return true;
    },
  );
  assert.throws(
    () => plain.serializeEntries([['color', 'red', '']]),
    (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
  );

  const adapter = createInlineCoreAdapter({ exports: extExports, memory: extMemory });
  for (const bad of ['not-an-array', 42, {}, [[42, 'red', '']], [null], [['name', 'v', ''], 'x']]) {
    assert.throws(
      () => adapter.serializeEntries(bad),
      (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.INVALID_INPUT,
      `invalid entries ${JSON.stringify(bad)}`,
    );
  }
  // Lone surrogate in a triple fails closed as INVALID_UTF8.
  assert.throws(
    () => adapter.serializeEntries([['color', 'red\ud800', '']]),
    (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8,
  );
});

test('M542 inline serializeEntries: kernel serialize status failures map to typed errors', () => {
  for (const [status, expectedCode] of [
    [4, INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED],
    [3, INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8],
    [11, INLINE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS],
    [12, INLINE_CORE_ADAPTER_ERROR.MISALIGNED],
    [7, INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR],
  ]) {
    const wrapped = { memory: extMemory };
    for (const key of Object.keys(extExports)) {
      if (key === 'memory') continue;
      wrapped[key] = (...args) => extExports[key](...args);
    }
    wrapped.air_style_inline_serialize_entries = () => status;
    const adapter = createInlineCoreAdapter({ exports: wrapped, memory: extMemory });
    assert.throws(
      () => adapter.serializeEntries(),
      (err) => {
        assert.ok(err instanceof InlineCoreAdapterError, `status ${status} type`);
        assert.equal(err.code, expectedCode, `status ${status} code`);
        return true;
      },
    );
  }
  // Malformed result buffer (non-null ptr with zero length) fails closed.
  const malformed = { memory: extMemory };
  for (const key of Object.keys(extExports)) {
    if (key === 'memory') continue;
    malformed[key] = (...args) => extExports[key](...args);
  }
  malformed.air_style_inline_serialize_entries = () => 0;
  malformed.air_style_inline_serialize_result_ptr = () => 1234;
  malformed.air_style_inline_serialize_result_len = () => 0;
  const adapter = createInlineCoreAdapter({ exports: malformed, memory: extMemory });
  assert.throws(
    () => adapter.serializeEntries(),
    (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
  );
});
