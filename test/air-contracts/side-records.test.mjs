import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as air from '../../src/air-contracts/index.mjs';
import {
  ANIMATION_DEFAULT,
  ANIMATION_DIRECTION_KEYWORDS,
  ANIMATION_FIELDS,
  ANIMATION_FILL_MODE_KEYWORDS,
  ANIMATION_PLAY_STATE_KEYWORDS,
  BOX_EXTRAS_FIELDS,
  FONT_STYLE_KEYWORDS,
  GRID_STYLE_DEFAULT,
  GRID_STYLE_FIELDS,
  GRID_TRACK_KIND_NAMES,
  TEXT_STROKE_ABSENT,
  TEXT_STROKE_COLOR_FIELDS,
  TEXT_STROKE_DEFAULT,
  TEXT_STROKE_FIELDS,
  TIMING_FUNCTION_KEYWORDS,
  TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD,
  TRANSFORM_ORIGIN_FIELDS,
  TRANSITION_DEFAULT,
  TRANSITION_FIELDS,
  validateAnimationRecord,
  validateBoxExtrasRecord,
  validateGridStyleRecord,
  validateTextStrokeRecord,
  validateTransformOriginRecord,
  validateTransitionRecord,
} from '../../src/air-contracts/side-records.mjs';
import { GRID_AUTO_FLOW, GRID_TRACK_KIND, TRANSFORM_ORIGIN } from '../../src/air-contracts/style-contract.mjs';
import { validateSideRecordContracts } from '../../src/air-contracts/validate.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { resolveTransformOrigin } from '../../src/air-input/transform.mjs';
import { normalizeBoxExtras } from '../../src/air-runtime/render-plan-style.mjs';
import { encodeStyleRecordV2, STYLE_RECORD_V2_STRIDE_WORDS } from '../../src/air-contracts/style-record-v2.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
  {},
).exports;
const adapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => adapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});
const parseAnimationShorthand = (text, options) => adapter.parseAnimationShorthand(text, options);
const parseGridTrackList = (text, options) => adapter.parseGridTrackList(text, options);
const parseTransitionLonghands = (decls, options) => adapter.parseTransitionLonghands(decls, options);
const parseTransitionShorthand = (text, options) => adapter.parseTransitionShorthand(text, options);
const serializeAnimationShorthand = (record) => adapter.serializeAnimationShorthand(record);
const serializeTransitionShorthand = (record) => adapter.serializeTransitionShorthand(record);

const ALL_VALIDATORS = [
  validateTextStrokeRecord,
  validateAnimationRecord,
  validateTransitionRecord,
  validateTransformOriginRecord,
  validateGridStyleRecord,
  validateBoxExtrasRecord,
];

const VP = { width: 1000, height: 800 };

function el(className, style = {}) {
  return {
    nodeId: 1,
    tagName: 'DIV',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className,
    attributes: {},
    style,
    flags: 0,
  };
}

function resolveWithRules(rules) {
  const resolver = createKernelTestHarness(rules);
  const nodes = rules.map((rule, i) => el(`c${i}`));
  const doc = {
    nodeId: 900,
    tagName: '#DOCUMENT',
    parentNode: null,
    childNodes: nodes,
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  for (const node of nodes) node.parentNode = doc;
  for (let i = 0; i < nodes.length; i += 1) nodes[i].className = `c${i}`;
  const res = resolver.resolveTree(doc, { viewport: VP });
  assert.equal(res.nodeErrors.length, 0, 'kernel resolve produced no node errors');
  return { resolver, nodes, res };
}

test('side-record enums are frozen, unique and contiguous from 0', () => {
  for (const [name, en] of Object.entries({ TRANSFORM_ORIGIN, GRID_AUTO_FLOW, GRID_TRACK_KIND })) {
    assert.equal(Object.isFrozen(en), true, `${name} must be frozen`);
    const vals = Object.values(en);
    assert.equal(new Set(vals).size, vals.length, `${name} duplicate values`);
    assert.deepEqual([...vals].sort((a, b) => a - b), Array.from({ length: vals.length }, (_, i) => i), `${name} must be 0..n-1`);
  }
  assert.equal(TRANSFORM_ORIGIN.DEFAULT_CENTER, 0);
  assert.equal(GRID_TRACK_KIND.LENGTH, 0);
  assert.equal(GRID_AUTO_FLOW.ROW, 0);
  // GRID_TRACK_KIND_NAMES maps the enum 1:1 onto parseSingleTrack type strings.
  assert.equal(Object.isFrozen(GRID_TRACK_KIND_NAMES), true);
  assert.deepEqual(Object.keys(GRID_TRACK_KIND_NAMES), ['length', 'fr', 'auto', 'min-content', 'max-content', 'minmax', 'fit-content', 'repeat', 'line-names']);
  assert.equal(Object.keys(GRID_TRACK_KIND_NAMES).length, Object.keys(GRID_TRACK_KIND).length);
  for (const [enumName, value] of Object.entries(GRID_TRACK_KIND)) {
    const trackName = enumName.toLowerCase().replace(/_/g, '-');
    assert.equal(GRID_TRACK_KIND_NAMES[trackName], value, `${trackName} must mirror GRID_TRACK_KIND.${enumName}`);
  }
});

test('field lists declare the side shapes without duplicates', () => {
  assert.deepEqual([...TEXT_STROKE_FIELDS], ['width', 'color']);
  assert.deepEqual([...TEXT_STROKE_COLOR_FIELDS], ['r', 'g', 'b', 'a']);
  assert.deepEqual([...TRANSFORM_ORIGIN_FIELDS], ['x', 'y']);
  assert.ok(ANIMATION_FIELDS.includes('duration') && ANIMATION_FIELDS.includes('name'));
  assert.deepEqual([...TRANSITION_FIELDS], ['property', 'duration', 'delay', 'timingFunction']);
  for (const field of TRANSITION_FIELDS) {
    assert.ok(field === 'property' || ANIMATION_FIELDS.includes(field), `${field} must be shared with ANIMATION_FIELDS`);
  }
  assert.ok(GRID_STYLE_FIELDS.includes('templateColumns') && GRID_STYLE_FIELDS.includes('columnStart'));
  assert.ok(BOX_EXTRAS_FIELDS.includes('textStroke') && BOX_EXTRAS_FIELDS.includes('animation') && BOX_EXTRAS_FIELDS.includes('transition'));
  assert.ok(BOX_EXTRAS_FIELDS.includes('fontStyle'), 'resolver always emits fontStyle on BoxExtras; contract must declare it');
  assert.ok(BOX_EXTRAS_FIELDS.includes('backgroundLayers'), 'normalizeBoxExtras always carries backgroundLayers; contract must declare it');
  assert.deepEqual([...FONT_STYLE_KEYWORDS], ['normal', 'italic', 'oblique']);
  assert.equal(Object.isFrozen(FONT_STYLE_KEYWORDS), true);
  assert.equal(TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD, 'transformOrigin');
  assert.equal(BOX_EXTRAS_FIELDS.includes(TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD), false, 'origin slot stays additive outside the frozen BoxExtras field list');
  assert.equal(Object.isFrozen(TEXT_STROKE_FIELDS), true);
  assert.equal(Object.isFrozen(GRID_STYLE_FIELDS), true);
  assert.equal(Object.isFrozen(TRANSITION_FIELDS), true);
  assert.equal(Object.isFrozen(ANIMATION_DIRECTION_KEYWORDS), true);
  assert.equal(Object.isFrozen(ANIMATION_FILL_MODE_KEYWORDS), true);
  assert.equal(Object.isFrozen(ANIMATION_PLAY_STATE_KEYWORDS), true);
  assert.equal(Object.isFrozen(TIMING_FUNCTION_KEYWORDS), true);
});

test('documented defaults validate in strict mode and absence validates as ok', () => {
  assert.equal(TEXT_STROKE_ABSENT, null);
  assert.equal(TEXT_STROKE_DEFAULT.width, 0);
  assert.deepEqual(validateTextStrokeRecord(TEXT_STROKE_DEFAULT, { strict: true }), { ok: true, errors: [] });
  assert.deepEqual(validateTextStrokeRecord(null), { ok: true, errors: [] });
  assert.deepEqual(validateTextStrokeRecord(undefined), { ok: true, errors: [] });
  assert.deepEqual(validateAnimationRecord(null), { ok: true, errors: [] });
  assert.deepEqual(validateTransitionRecord(null), { ok: true, errors: [] });
  assert.deepEqual(validateTransformOriginRecord(null), { ok: true, errors: [] });
  assert.deepEqual(validateGridStyleRecord(null), { ok: true, errors: [] });
  assert.deepEqual(validateBoxExtrasRecord(null), { ok: true, errors: [] });
  assert.equal(validateGridStyleRecord(GRID_STYLE_DEFAULT, { strict: true }).ok, true);
  assert.equal(validateAnimationRecord(ANIMATION_DEFAULT, { strict: true }).ok, true);
  assert.equal(validateTransitionRecord(TRANSITION_DEFAULT, { strict: true }).ok, true, 'TRANSITION_DEFAULT must pass the transition validator in strict mode');
  assert.equal(validateAnimationRecord(TRANSITION_DEFAULT, { strict: true }).ok, true, 'property is accepted and validated by the shared animation/transition validator');
});

test('textStroke: canonical, boundary, and rejection matrix', () => {
  assert.equal(validateTextStrokeRecord({ width: 0, color: { r: 0, g: 0, b: 0, a: 0 } }).ok, true);
  assert.equal(validateTextStrokeRecord({ width: 2.5, color: { r: 1, g: 0.5, b: 0.25, a: 1 } }).ok, true);
  for (const badWidth of [-1, NaN, Infinity, '2', null, {}]) {
    const r = validateTextStrokeRecord({ width: badWidth, color: { r: 0, g: 0, b: 0, a: 1 } });
    assert.equal(r.ok, false, `width=${String(badWidth)} must fail`);
    assert.match(r.errors.join(' '), /width/);
  }
  for (const badColor of [null, 'red', 4]) {
    assert.equal(validateTextStrokeRecord({ width: 1, color: badColor }).ok, false, `color=${String(badColor)} must fail`);
  }
  for (const ch of ['r', 'g', 'b', 'a']) {
    const color = { r: 0, g: 0, b: 0, a: 1 };
    color[ch] = 1.01;
    assert.equal(validateTextStrokeRecord({ width: 1, color }).ok, false, `${ch}=1.01 must fail`);
    color[ch] = -0.01;
    assert.equal(validateTextStrokeRecord({ width: 1, color }).ok, false, `${ch}=-0.01 must fail`);
    color[ch] = NaN;
    assert.equal(validateTextStrokeRecord({ width: 1, color }).ok, false, `${ch}=NaN must fail`);
  }
  for (const bad of [0, 'x', true, [], () => null]) {
    const r = validateTextStrokeRecord(bad);
    assert.equal(r.ok, false);
    assert.ok(Array.isArray(r.errors) && r.errors.length > 0);
  }
});

test('textStroke strict mode requires complete color and rejects unknown fields', () => {
  const partial = { width: 1, color: { r: 1 } };
  assert.equal(validateTextStrokeRecord(partial).ok, true, 'partial color falls back to element color');
  assert.equal(validateTextStrokeRecord(partial, { strict: true }).ok, false);
  const extra = { width: 1, color: { r: 0, g: 0, b: 0, a: 1 }, bogus: 1 };
  assert.equal(validateTextStrokeRecord(extra).ok, true, 'unknown fields tolerated by default');
  assert.equal(validateTextStrokeRecord(extra, { strict: true }).ok, false);
  const extraColor = { width: 1, color: { r: 0, g: 0, b: 0, a: 1, z: 9 } };
  assert.equal(validateTextStrokeRecord(extraColor, { strict: true }).ok, false);
});

test('animation record: duration/delay/iterationCount rules and enum/timing vocabulary', () => {
  assert.equal(validateAnimationRecord({ name: 'fade', duration: 0 }).ok, true);
  assert.equal(validateAnimationRecord({ name: 'fade', duration: 1.5, delay: -0.5 }).ok, true, 'negative delay is CSS-legal');
  assert.equal(validateAnimationRecord({ iterationCount: 'infinite' }).ok, true);
  assert.equal(validateAnimationRecord({ iterationCount: 2 }).ok, true);
  assert.equal(validateAnimationRecord({ duration: -1 }).ok, false);
  assert.equal(validateAnimationRecord({ duration: NaN }).ok, false);
  assert.equal(validateAnimationRecord({ delay: Infinity }).ok, false);
  assert.equal(validateAnimationRecord({ iterationCount: 0 }).ok, false);
  assert.equal(validateAnimationRecord({ iterationCount: -2 }).ok, false);
  assert.equal(validateAnimationRecord({ name: 42 }).ok, false);
  assert.equal(validateAnimationRecord('fade 1s').ok, false, 'bare string is the BoxExtras form, not the record form');
  assert.equal(validateAnimationRecord({ bogus: 1 }, { strict: true }).ok, false);
  assert.equal(validateAnimationRecord({ bogus: 1 }).ok, true);
  // property is type-checked even in non-strict mode (shared with transition)
  assert.equal(validateAnimationRecord({ property: 123 }).ok, false);
  assert.equal(validateAnimationRecord({ property: 'opacity' }).ok, true);
  assert.equal(validateAnimationRecord({ property: 'not a property' }).ok, false);
  // enum fields reject values outside the CSS vocabularies
  for (const good of ANIMATION_DIRECTION_KEYWORDS) assert.equal(validateAnimationRecord({ direction: good }).ok, true, `direction=${good}`);
  assert.equal(validateAnimationRecord({ direction: 'sideways' }).ok, false);
  for (const good of ANIMATION_FILL_MODE_KEYWORDS) assert.equal(validateAnimationRecord({ fillMode: good }).ok, true, `fillMode=${good}`);
  assert.equal(validateAnimationRecord({ fillMode: 'auto' }).ok, false);
  for (const good of ANIMATION_PLAY_STATE_KEYWORDS) assert.equal(validateAnimationRecord({ playState: good }).ok, true, `playState=${good}`);
  assert.equal(validateAnimationRecord({ playState: 'stopped' }).ok, false);
  for (const good of [...TIMING_FUNCTION_KEYWORDS, 'cubic-bezier(0.1, 0.2, 0.3, 1)', 'steps(4, end)', 'linear(0, 1)']) {
    assert.equal(validateAnimationRecord({ timingFunction: good }).ok, true, `timingFunction=${good}`);
  }
  for (const bad of ['bogus', 'cubic-bezier(2, 0, 0, 1)', 'cubic-bezier(0, 0, 0)', 'steps(0)', 'steps(2, sideways)', 'linear()', '']) {
    assert.equal(validateAnimationRecord({ timingFunction: bad }).ok, false, `timingFunction=${bad}`);
  }
  assert.equal(validateAnimationRecord({ name: 'fade', timingFunction: 42 }).ok, false);
});

test('transition record: TRANSITION_DEFAULT strict, property/enum validation and strict field subset', () => {
  assert.equal(validateTransitionRecord(TRANSITION_DEFAULT, { strict: true }).ok, true);
  assert.equal(validateTransitionRecord({ property: 'opacity', duration: 0.2, delay: -0.1, timingFunction: 'ease-in' }, { strict: true }).ok, true);
  for (const prop of ['all', 'none', 'opacity', 'background-color', '-webkit-transform', '--custom-prop']) {
    assert.equal(validateTransitionRecord({ property: prop }).ok, true, `property=${prop}`);
  }
  for (const bad of ['', ' ', '123', 'has space', 'foo;bar', 42, {}]) {
    assert.equal(validateTransitionRecord({ property: bad }).ok, false, `property=${JSON.stringify(bad)}`);
  }
  assert.equal(validateTransitionRecord({ property: 123 }).ok, false);
  assert.equal(validateTransitionRecord({ duration: -1 }).ok, false);
  assert.equal(validateTransitionRecord({ delay: Infinity }).ok, false);
  assert.equal(validateTransitionRecord({ timingFunction: 'bogus' }).ok, false);
  assert.equal(validateTransitionRecord({ name: 'fade' }, { strict: true }).ok, false, 'animation-only fields are unknown for transitions in strict mode');
  assert.equal(validateTransitionRecord({ name: 'fade' }).ok, true, 'non-strict tolerates unknown fields');
  assert.equal(validateTransitionRecord('opacity .2s').ok, false, 'verbatim string is the BoxExtras form');
});

test('boxExtras: verbatim animation/transition strings only (current producer/normalizeBoxExtras shape)', () => {
  assert.equal(validateBoxExtrasRecord({ animation: 'fade 1s ease-in 2', transition: 'opacity .2s' }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({ animation: null, transition: null }, { strict: true }).ok, true);
  // structured objects are not BoxExtras values: resolver emits strings and normalizeBoxExtras drops objects
  const animObj = validateBoxExtrasRecord({ animation: { name: 'fade', duration: 1 } });
  assert.equal(animObj.ok, false);
  assert.match(animObj.errors.join(' '), /verbatim CSS string or null/);
  assert.equal(validateBoxExtrasRecord({ animation: { name: 'fade', duration: 1 } }, { strict: true }).ok, false);
  assert.equal(validateBoxExtrasRecord({ transition: { duration: 1 } }).ok, false);
  assert.equal(validateBoxExtrasRecord({ transition: TRANSITION_DEFAULT }, { strict: true }).ok, false);
  assert.equal(validateBoxExtrasRecord({ animation: 42 }).ok, false);
  assert.equal(validateBoxExtrasRecord({ transition: [] }).ok, false);
  assert.equal(validateBoxExtrasRecord({ textStroke: { width: 1, color: { r: 0, g: 0, b: 0, a: 1 } } }).ok, true);
  assert.equal(validateBoxExtrasRecord({ textStroke: { width: -1, color: { r: 0, g: 0, b: 0, a: 1 } } }).ok, false);
  assert.equal(validateBoxExtrasRecord({}).ok, true);
  assert.equal(validateBoxExtrasRecord({ textStroke: null }).ok, true);
});

test('boxExtras additive transformOrigin slot validates as a resolved pixel pair', () => {
  assert.equal(validateBoxExtrasRecord({ transformOrigin: { x: 10, y: 20 } }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({ transformOrigin: { x: 0, y: 0 } }).ok, true);
  assert.equal(validateBoxExtrasRecord({ transformOrigin: { kind: 'center' } }).ok, false);
  assert.equal(validateBoxExtrasRecord({ transformOrigin: { x: 1 } }).ok, false);
  assert.equal(validateBoxExtrasRecord({ transformOrigin: null }).ok, true);
  assert.equal(validateBoxExtrasRecord({ bogus: 1 }).ok, true, 'unknown BoxExtras fields tolerated by default');
  assert.equal(validateBoxExtrasRecord({ bogus: 1 }, { strict: true }).ok, false);
});

test('boxExtras fontStyle accepts only resolver-normalized keywords (M620)', () => {
  for (const style of FONT_STYLE_KEYWORDS) {
    assert.equal(validateBoxExtrasRecord({ fontStyle: style }, { strict: true }).ok, true, `fontStyle=${style}`);
  }
  // absent / null reads as undeclared, consistent with sibling verbatim fields
  assert.equal(validateBoxExtrasRecord({}).ok, true);
  assert.equal(validateBoxExtrasRecord({ fontStyle: null }).ok, true);
  assert.equal(validateBoxExtrasRecord({ fontStyle: undefined }).ok, true);
  // raw CSS input is not the producer output shape: parseFontStyle normalizes first
  for (const bad of ['ITALIC', 'oblique 20deg', 'oblique 14deg', ' italic ', '', 'normal italic']) {
    const r = validateBoxExtrasRecord({ fontStyle: bad }, { strict: true });
    assert.equal(r.ok, false, `fontStyle=${JSON.stringify(bad)} must fail`);
    assert.match(r.errors.join(' '), /fontStyle/);
  }
  for (const bad of [42, true, {}, ['italic']]) {
    assert.equal(validateBoxExtrasRecord({ fontStyle: bad }).ok, false, `fontStyle=${JSON.stringify(bad)} must fail`);
  }
  // mutation teeth: dropping the declaration from BOX_EXTRAS_FIELDS must fail self-check
  const withoutFontStyle = BOX_EXTRAS_FIELDS.filter((f) => f !== 'fontStyle');
  const mutated = validateSideRecordContracts({ boxExtrasFields: withoutFontStyle });
  assert.equal(mutated.ok, false);
  assert.match(mutated.errors.join(' '), /BOX_EXTRAS_FIELDS must declare fontStyle/);
});

test('boxExtras transformOrigin accepts resolver token form alongside pixel pair (M620)', () => {
  assert.equal(validateBoxExtrasRecord({ transformOrigin: { x: '0%', y: '0%', z: null } }, { strict: true }).ok, true, 'resolver parseTransformOrigin token form');
  assert.equal(validateBoxExtrasRecord({ transformOrigin: { x: '100%', y: '50%', z: '10px' } }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({ transformOrigin: { x: 'left', y: 'top' } }).ok, true);
  assert.equal(validateBoxExtrasRecord({ transformOrigin: { x: '0%', y: 0, z: null } }).ok, false, 'mixed token/pixel axes rejected');
  assert.equal(validateBoxExtrasRecord({ transformOrigin: { x: '', y: '0%', z: null } }).ok, false, 'empty token rejected');
  assert.equal(validateBoxExtrasRecord({ transformOrigin: { x: '0%', y: '0%', z: 5 } }).ok, false, 'numeric z rejected');
  assert.equal(validateBoxExtrasRecord({ transformOrigin: { x: '0%', y: '0%', z: null, bogus: 1 } }, { strict: true }).ok, false, 'unknown token field rejected in strict mode');
  // pixel-only validator unchanged: token form stays a BoxExtras-only shape
  assert.equal(validateTransformOriginRecord({ x: '0%', y: '0%', z: null }).ok, false, 'validateTransformOriginRecord remains pixel-pair only');
});

test('transformOrigin: resolved { x, y } pixel pair matching air-input resolveTransformOrigin', () => {
  assert.equal(validateTransformOriginRecord({ x: 0, y: 0 }, { strict: true }).ok, true);
  assert.equal(validateTransformOriginRecord({ x: 25, y: 45.5 }).ok, true);
  assert.equal(validateTransformOriginRecord({ x: -10, y: 120 }).ok, true, 'resolved origins may be negative or outside the box');
  // old keyword/kind shape and raw CSS inputs are not the producer output shape
  assert.equal(validateTransformOriginRecord({ kind: 'center' }).ok, false);
  assert.equal(validateTransformOriginRecord({ kind: 'keywords', keywords: ['top', 'left'] }).ok, false);
  assert.equal(validateTransformOriginRecord({ kind: 'lengths', x: '10px', y: '50%' }).ok, false);
  assert.equal(validateTransformOriginRecord({ keywords: ['bottom'] }).ok, false);
  assert.equal(validateTransformOriginRecord('left top').ok, false);
  assert.equal(validateTransformOriginRecord([10, 20]).ok, false);
  assert.equal(validateTransformOriginRecord({ x: 1 }).ok, false, 'both axes are required');
  assert.equal(validateTransformOriginRecord({ y: 1 }).ok, false);
  assert.equal(validateTransformOriginRecord({ x: 'left', y: 'top' }).ok, false);
  assert.equal(validateTransformOriginRecord({ x: NaN, y: 0 }).ok, false);
  assert.equal(validateTransformOriginRecord({ x: 0, y: Infinity }).ok, false);
  assert.equal(validateTransformOriginRecord({ x: 0, y: 0, kind: 'center' }, { strict: true }).ok, false, 'unknown fields rejected in strict mode');
  // real producer outputs validate
  const box = { x: 0, y: 0, width: 100, height: 60 };
  for (const raw of [undefined, null, '50% 50%', 'left top', 'top left', 'right bottom', 'bottom right', 'top center', 'center left', 'right 25%', '10px 20px', [10, 20], ['right', 'bottom'], { x: '25%', y: '50%' }, 'top', '25%', 'left', '-10px 5px', 'bogus 10px']) {
    const resolved = resolveTransformOrigin(raw, box);
    assert.equal(validateTransformOriginRecord(resolved, { strict: true }).ok, true, `resolved origin for ${JSON.stringify(raw)} must validate`);
  }
});

test('grid record: canonical tracks, autoFlow phrases, gaps and alignment/lines', () => {
  const good = {
    templateColumns: [
      { type: 'length', unit: 'px', value: 100 },
      { type: 'fr', value: 1 },
      { type: 'minmax', min: { type: 'auto' }, max: { type: 'length', unit: 'px', value: 200 } },
      { type: 'fit-content', value: { type: 'length', unit: '%', value: 50 } },
      { type: 'repeat', count: 3, tracks: [{ type: 'auto' }] },
      { type: 'line-names', names: ['a', 'b-c'] },
      { type: 'min-content' },
      { type: 'max-content' },
    ],
    templateRows: [],
    autoRows: [{ type: 'auto' }],
    autoColumns: [{ type: 'length', unit: 'calc', value: 0, expression: 'calc(100px + 1rem)' }],
    autoFlow: 'row dense',
    columnGap: 8,
    rowGap: 0,
    justifyItems: 'center',
    alignItems: 'first baseline',
    alignSelf: 'auto',
    justifySelf: 'right',
    columnStart: 'span 2',
    columnEnd: 'span 2 foo',
    rowStart: 'foo -1',
    rowEnd: '-1',
  };
  assert.deepEqual(validateGridStyleRecord(good, { strict: true }), { ok: true, errors: [] });
  assert.equal(validateGridStyleRecord({ autoFlow: 'dense' }).ok, false, 'resolver output is normalized; bare dense is pre-normalization input');
  assert.equal(validateGridStyleRecord({ autoFlow: 'row row' }).ok, false);
  assert.equal(validateGridStyleRecord({ autoFlow: 'diagonal' }).ok, false);
  assert.equal(validateGridStyleRecord({ autoFlow: 'row dense' }).ok, true);
  assert.equal(validateGridStyleRecord({ autoFlow: 'column dense' }).ok, true);
  assert.equal(validateGridStyleRecord({ autoFlow: ' ROW  DENSE ' }).ok, false, 'only resolver-normalized phrases are output shapes');
  assert.equal(validateGridStyleRecord({ autoFlow: 'ROW' }).ok, false);
  assert.equal(validateGridStyleRecord({ columnGap: -1 }).ok, false);
  assert.equal(validateGridStyleRecord({ rowGap: NaN }).ok, false);
  assert.equal(validateGridStyleRecord({ columnStart: '' }).ok, false);
  assert.equal(validateGridStyleRecord({ justifyItems: 3 }).ok, false);
});

test('grid alignment fields and grid lines enforce producer grammars', () => {
  // per-property alignment allowlists (side-records GRID_ALIGNMENT_KEYWORDS)
  assert.equal(validateGridStyleRecord({ alignItems: 'left' }).ok, false, 'left is justify-only');
  assert.equal(validateGridStyleRecord({ justifyItems: 'left' }).ok, true);
  assert.equal(validateGridStyleRecord({ justifyItems: 'right' }).ok, true);
  assert.equal(validateGridStyleRecord({ alignItems: 'center' }).ok, true);
  assert.equal(validateGridStyleRecord({ alignItems: 'first baseline' }).ok, true);
  assert.equal(validateGridStyleRecord({ alignSelf: 'auto' }).ok, true);
  assert.equal(validateGridStyleRecord({ alignSelf: 'left' }).ok, false, 'align-self has no left');
  assert.equal(validateGridStyleRecord({ justifySelf: 'left' }).ok, true);
  assert.equal(validateGridStyleRecord({ justifySelf: 'stretch' }).ok, true);
  assert.equal(validateGridStyleRecord({ justifySelf: 'CENTER' }).ok, false, 'output keywords are lowercase');
  assert.equal(validateGridStyleRecord({ justifyItems: 'middle' }).ok, false);
  // normalizeGridLine output grammar
  for (const good of ['auto', '-1', '2', 'span 2', 'span foo', 'span 2 foo', 'foo', 'foo 2', 'foo -1', '-foo 2']) {
    assert.equal(validateGridStyleRecord({ columnStart: good }).ok, true, `grid line ${good}`);
  }
  for (const bad of ['0', '00', '+2', '02', 'span', 'span 0', 'span -3', 'span foo 2', 'span 2 foo bar', 'foo 0', 'foo +2', 'foo bar', 'auto foo', 'none', 'inherit', 'auto auto', ' 2']) {
    assert.equal(validateGridStyleRecord({ columnStart: bad }).ok, false, `grid line ${bad}`);
  }
  assert.equal(validateGridStyleRecord({ rowEnd: 42 }).ok, false);
});

test('grid track rejection matrix mirrors the producer grammar', () => {
  const bad = (track) => validateGridStyleRecord({ templateColumns: [track] }).ok === false;
  const badAuto = (track) => validateGridStyleRecord({ autoRows: [track] }).ok === false;
  assert.equal(bad({ type: 'bogus' }), true);
  assert.equal(bad({ type: 'length', unit: 'pt', value: 1 }), true);
  assert.equal(bad({ type: 'length', unit: 'px', value: -1 }), true);
  assert.equal(bad({ type: 'length', unit: 'calc', value: 0 }), true, 'calc track without expression');
  assert.equal(bad({ type: 'length', unit: 'calc', value: 5, expression: 'calc(100% - 20px)' }), true, 'calc tracks always carry value 0');
  assert.equal(bad({ type: 'length', unit: 'calc', value: 0, expression: 'garbage((' }), true);
  assert.equal(bad({ type: 'length', unit: 'calc', value: 0, expression: 'calc(10px - 100px)' }), true, 'provably negative calc rejected');
  assert.equal(bad({ type: 'length', unit: 'px', value: 10, expression: 'calc(10px)' }), false, 'non-strict tolerates extra fields');
  assert.equal(validateGridStyleRecord({ templateColumns: [{ type: 'length', unit: 'px', value: 10, expression: 'calc(10px)' }] }, { strict: true }).ok, false, 'strict rejects expression on non-calc length');
  assert.equal(bad({ type: 'fr', value: -1 }), true);
  assert.equal(bad({ type: 'minmax', min: { type: 'fr', value: 1 }, max: { type: 'auto' } }), true, 'fr min rejected upstream');
  assert.equal(bad({ type: 'minmax', min: { type: 'minmax', min: { type: 'auto' }, max: { type: 'auto' } }, max: { type: 'auto' } }), true);
  assert.equal(bad({ type: 'minmax', min: { type: 'fit-content', value: { type: 'length', unit: 'px', value: 1 } }, max: { type: 'auto' } }), true);
  assert.equal(bad({ type: 'fit-content', value: { type: 'auto' } }), true);
  assert.equal(bad({ type: 'repeat', count: 0, tracks: [{ type: 'auto' }] }), true);
  // repeat count canonical form (P2-1): producer accepts digits-only text and
  // emits Number(...), so the record layer requires a numeric positive integer;
  // '2' / '2.0' text counts and 2.5 are rejected, real producer output passes.
  assert.equal(bad({ type: 'repeat', count: '2', tracks: [{ type: 'auto' }] }), true, 'string count is not the producer record shape');
  assert.equal(bad({ type: 'repeat', count: '2.0', tracks: [{ type: 'auto' }] }), true);
  assert.equal(bad({ type: 'repeat', count: 2.5, tracks: [{ type: 'auto' }] }), true);
  assert.equal(validateGridStyleRecord({ templateColumns: [{ type: 'repeat', count: 2, tracks: [{ type: 'auto' }] }] }).ok, true, 'canonical integer count from the producer passes');
  assert.equal(parseGridTrackList('repeat(2.0, 1fr)', { kind: 'template' }), null, 'producer rejects non-digit count text before Number()');
  assert.equal(parseGridTrackList('repeat(2, 1fr)', { kind: 'template' })[0].count, 2);
  assert.equal(bad({ type: 'repeat', count: 2, tracks: [] }), true);
  assert.equal(bad({ type: 'repeat', count: 2, tracks: [{ type: 'line-names', names: ['a'] }] }), true, 'repeat body needs a non-line-names track');
  assert.equal(bad({ type: 'repeat', count: 2, tracks: [{ type: 'repeat', count: 1, tracks: [{ type: 'auto' }] }] }), true, 'nested repeat rejected upstream');
  assert.equal(bad({ type: 'line-names', names: ['1bad'] }), true);
  assert.equal(bad({ type: 'line-names', names: [] }), true);
  const lineNamesOk = (names) => validateGridStyleRecord({ templateColumns: [{ type: 'line-names', names }, { type: 'fr', value: 1 }] }).ok;
  assert.equal(lineNamesOk(['a', 'b-c']), true);
  assert.equal(lineNamesOk(['-foo']), true, 'leading-hyphen custom ident accepted like isValidGridLineName');
  assert.equal(lineNamesOk(['--foo']), false);
  assert.equal(lineNamesOk(['1bad']), false);
  assert.equal(lineNamesOk(['auto']), false, 'reserved auto line name rejected');
  assert.equal(lineNamesOk(['span']), false, 'reserved span line name rejected');
  assert.equal(lineNamesOk(['none']), false, 'reserved none line name rejected');
  assert.equal(lineNamesOk(['inherit']), false);
  assert.equal(bad(null), true);
  assert.equal(validateGridStyleRecord({ templateColumns: [{ type: 'line-names', names: ['a'] }, { type: 'line-names', names: ['b'] }, { type: 'fr', value: 1 }] }).ok, false, 'adjacent line-name brackets rejected by tokenizer');
  assert.equal(validateGridStyleRecord({ templateColumns: [{ type: 'line-names', names: ['a'] }] }).ok, false, 'line-names only list has no track');
  assert.equal(validateGridStyleRecord({ templateColumns: '100px 1fr' }).ok, false, 'string form is the air-layout adapter input, not this contract');
  assert.equal(validateGridStyleRecord({ templateColumns: [null] }).ok, false);
  // auto rows/columns (kind:'auto') reject repeat() and line-names and empty lists
  assert.equal(badAuto({ type: 'repeat', count: 2, tracks: [{ type: 'auto' }] }), true);
  assert.equal(badAuto({ type: 'repeat', count: 'auto-fill', tracks: [{ type: 'length', unit: 'px', value: 10 }] }), true);
  assert.equal(badAuto({ type: 'line-names', names: ['a'] }), true);
  assert.equal(validateGridStyleRecord({ autoRows: [] }).ok, false);
  assert.equal(validateGridStyleRecord({ autoColumns: [{ type: 'auto' }] }).ok, true);
  // auto-fill/auto-fit repeat body must be fixed-size and cannot be fr
  assert.equal(bad({ type: 'repeat', count: 'auto-fill', tracks: [{ type: 'fr', value: 1 }] }), true);
  assert.equal(bad({ type: 'repeat', count: 'auto-fit', tracks: [{ type: 'auto' }] }), true);
  assert.equal(bad({ type: 'repeat', count: 'auto-fill', tracks: [{ type: 'minmax', min: { type: 'auto' }, max: { type: 'fr', value: 1 } }] }), true);
  assert.equal(bad({ type: 'repeat', count: 'auto-fill', tracks: [{ type: 'length', unit: 'px', value: 100 }, { type: 'line-names', names: ['a'] }, { type: 'minmax', min: { type: 'length', unit: 'px', value: 100 }, max: { type: 'fr', value: 1 } }] }), false);
  // template auto-repeat tracks: at most one and everything else fixed-size / fixed repeat
  assert.equal(bad({ type: 'repeat', count: 'auto-fill', tracks: [{ type: 'length', unit: 'px', value: 100 }] }), false);
  const autoRepeat = { type: 'repeat', count: 'auto-fit', tracks: [{ type: 'minmax', min: { type: 'length', unit: 'px', value: 100 }, max: { type: 'fr', value: 1 } }] };
  assert.equal(validateGridStyleRecord({ templateColumns: [autoRepeat, { type: 'auto' }] }).ok, false, 'auto alongside auto-repeat rejected');
  assert.equal(validateGridStyleRecord({ templateColumns: [autoRepeat, { type: 'fr', value: 1 }] }).ok, false);
  assert.equal(validateGridStyleRecord({ templateColumns: [autoRepeat, { type: 'repeat', count: 2, tracks: [{ type: 'auto' }] }] }).ok, false, 'non-fixed repeat alongside auto-repeat rejected');
  assert.equal(validateGridStyleRecord({ templateColumns: [autoRepeat, { type: 'repeat', count: 2, tracks: [{ type: 'length', unit: 'px', value: 10 }] }, { type: 'line-names', names: ['x'] }] }).ok, true);
  assert.equal(validateGridStyleRecord({ templateColumns: [autoRepeat, { type: 'repeat', count: 2, tracks: [{ type: 'length', unit: 'px', value: 10 }] }, { type: 'auto' }] }).ok, false, 'auto track alongside auto-repeat rejected even with a fixed repeat present');
  assert.equal(bad({ type: 'repeat', count: '2', tracks: [{ type: 'length', unit: 'px', value: 10 }] }), true, 'string count is also non-canonical inside a fixed-repeat sibling slot');
  assert.equal(validateGridStyleRecord({ templateColumns: [{ ...autoRepeat }, { type: 'repeat', count: 'auto-fill', tracks: [{ type: 'length', unit: 'px', value: 10 }] }] }).ok, false, 'at most one auto-repeat');
});

test('grid calc expressions mirror producer checkMathExpression acceptance', () => {
  // CSS Grid track lengths are <length-percentage>: calc/min/max/clamp must
  // resolve to a length (units required, no division by zero, no negative
  // results). Expected accept/reject below are CSS-spec literals, not a
  // producer comparison.
  const accepted = [
    'calc(100% - 20px)',
    'calc(10px + 2rem)',
    'calc(10px * 2)',
    'calc(10px / 2)',
    'calc((10px))',
    'clamp(10px, 20px, 30px)',
    'min(10px, 2em)',
    'max(10px, 5vh)',
    'calc(100% - 1200px)',
  ];
  const rejected = [
    'calc(10px - 100px)',
    'calc(-10px)',
    'calc(10px * 2px)',
    'calc(10px / 0)',
    'calc(10px + 5)',
    'clamp(10px, 20px)',
    'min()',
    'garbage((',
    'calc(',
    '  ',
  ];
  for (const expression of accepted) {
    const producer = parseGridTrackList(expression, { kind: 'template' });
    assert.notEqual(producer, null, `producer must accept ${expression}`);
    const record = { templateColumns: [{ type: 'length', unit: 'calc', value: 0, expression }] };
    assert.equal(validateGridStyleRecord(record).ok, true, `validator must accept ${expression}`);
    assert.equal(validateGridStyleRecord({ templateColumns: producer }, { strict: true }).ok, true, `producer output for ${expression}`);
  }
  for (const expression of rejected) {
    assert.equal(parseGridTrackList(expression, { kind: 'template' }), null, `producer must reject ${expression}`);
    const record = { templateColumns: [{ type: 'length', unit: 'calc', value: 0, expression }] };
    assert.equal(validateGridStyleRecord(record).ok, false, `validator must reject ${expression}`);
  }
});

test('grid calc expression parity: kernel parseGridTrackList accepts unitless calc(5)', {
  todo: 'kernel parseGridTrackList accepts calc(5) as a length track although CSS length-percentage requires a unit; the contract validator rejects it (unitless calc result)',
}, () => {
  const expression = 'calc(5)';
  const producer = parseGridTrackList(expression, { kind: 'template' });
  assert.equal(producer, null, 'producer must reject unitless calc length');
  const record = { templateColumns: [{ type: 'length', unit: 'calc', value: 0, expression }] };
  assert.equal(validateGridStyleRecord(record).ok, false, 'validator rejects unitless calc result');
});

test('grid template/auto track lists match real parseGridTrackList outputs', () => {
  const templates = [
    '100px 1fr',
    '[main] 1fr [side] 2fr',
    'repeat(auto-fill, minmax(100px, 1fr))',
    'repeat(auto-fit, 100px minmax(min-content, 120px))',
    'repeat(2, [a] 1fr)',
    'fit-content(20%)',
    'fit-content(calc(100% - 20px))',
    'calc(100% - 20px) 1fr',
    'clamp(10px, 20px, 30px)',
    'min(10px, 2em)',
    '[-foo] auto',
    'repeat(2, 10px 20px)',
    'none',
    '0',
  ];
  for (const text of templates) {
    const parsed = parseGridTrackList(text, { kind: 'template' });
    assert.notEqual(parsed, null, `producer must accept ${text}`);
    assert.equal(validateGridStyleRecord({ templateColumns: parsed }, { strict: true }).ok, true, `validator must accept producer output for ${text}`);
  }
  const autos = ['100px 1fr', 'minmax(40px, auto)', 'auto 60px', 'calc(100% - 20px)', 'fit-content(20%)', 'minmax(min-content, 1fr)', '0'];
  for (const text of autos) {
    const parsed = parseGridTrackList(text, { kind: 'auto' });
    assert.notEqual(parsed, null, `producer must accept auto ${text}`);
    assert.equal(validateGridStyleRecord({ autoRows: parsed }, { strict: true }).ok, true, `validator must accept auto producer output for ${text}`);
  }
  for (const rejected of ['none', 'repeat(2, 1fr)', '[a] 100px', 'repeat(auto-fill, 100px)', 'garbage']) {
    assert.equal(parseGridTrackList(rejected, { kind: 'auto' }), null, `producer must reject auto ${rejected}`);
  }
});

test('real kernel getGridStyle output validates in strict mode', () => {
  const { resolver, nodes } = resolveWithRules([
    { selector: '.c0', declarations: { display: 'grid' } },
    {
      selector: '.c1',
      declarations: {
        display: 'grid',
        gridTemplateColumns: '[main] repeat(auto-fit, minmax(140px, 1fr)) [side]',
        gridTemplateRows: 'auto 80px calc(100% - 20px)',
        gridAutoRows: 'minmax(40px, auto)',
        gridAutoColumns: '60px',
        gridAutoFlow: 'dense column',
        columnGap: '1rem',
        rowGap: '12px',
        gridColumnStart: 'span 2',
        gridColumnEnd: '0',
        gridRowStart: '3',
        gridRowEnd: '-1',
        justifyItems: 'left',
        alignItems: 'first baseline',
      },
    },
    {
      selector: '.c2',
      declarations: {
        display: 'inline-grid',
        gridTemplateColumns: 'repeat(2, [a] 1fr) fit-content(20%)',
        gridAutoRows: 'repeat(auto-fill, minmax(10px, 1fr))',
      },
    },
  ]);
  const s0 = resolver.getGridStyle(nodes[0]);
  const s1 = resolver.getGridStyle(nodes[1]);
  const s2 = resolver.getGridStyle(nodes[2]);
  // The kernel emits no grid side row when no grid-* longhand is declared.
  assert.equal(s0, null, 'display:grid alone carries no grid style side row');
  assert.deepEqual(validateGridStyleRecord(s0, { strict: true }), { ok: true, errors: [] });
  assert.deepEqual(validateGridStyleRecord(s1, { strict: true }), { ok: true, errors: [] });
  assert.deepEqual(validateGridStyleRecord(s2, { strict: true }), { ok: true, errors: [] });
  // CSS-spec literals: columnGap 1rem -> 16px, rowGap 12px, grid line
  // '0' is not a valid line so it normalizes to auto, grid-auto-flow
  // 'dense column' canonicalizes to 'column dense'.
  assert.equal(s1.columnEnd, 'auto', 'grid-column-end 0 normalizes to auto');
  assert.equal(s1.columnStart, 'span 2');
  assert.equal(s1.rowStart, '3');
  assert.equal(s1.rowEnd, '-1');
  assert.equal(s1.columnGap, 16);
  assert.equal(s1.rowGap, 12);
  assert.equal(s1.autoFlow, 'column dense');
  assert.deepEqual(s1.autoColumns, [{ type: 'length', unit: 'px', value: 60 }]);
  assert.equal(s1.autoRows[0].type, 'minmax', 'grid-auto-rows never contains repeat/line-names in producer output');
  assert.equal(s1.autoRows.some((t) => t.type === 'repeat' || t.type === 'line-names'), false);
  // grid-auto-rows cannot repeat: the repeat(auto-fill, ...) declaration is
  // not representable as an auto row and falls back to the initial auto track.
  assert.deepEqual(s2.autoRows, [{ type: 'auto' }]);
  assert.equal(s2.templateColumns[0].type, 'repeat');
  assert.equal(s2.templateColumns[0].count, 2);
  assert.equal(s2.templateColumns[1].type, 'fit-content');
});

test('real kernel computedBox and normalizeBoxExtras outputs validate in strict mode', () => {
  const { resolver, nodes } = resolveWithRules([
    {
      selector: '.c0',
      declarations: {
        '-webkit-text-stroke': '2px red',
        animation: 'fade 1s ease-in 2',
        transition: 'opacity .2s',
        objectFit: 'contain',
      },
    },
    { selector: '.c1', declarations: { animation: 'spin 2s linear infinite' } },
  ]);
  const box0 = resolver.getComputedBox(nodes[0]);
  const anim0 = resolver.getAnimationStyle(nodes[0]);
  assert.ok(box0 && box0.textStroke && typeof box0.textStroke.width === 'number');
  assert.deepEqual(box0.textStroke, { width: 2, color: { r: 1, g: 0, b: 0, a: 1 } });
  assert.equal(box0.objectFit, 'contain');
  const raw = {
    objectFit: box0.objectFit,
    objectPosition: box0.objectPosition,
    clipPath: box0.clipPath,
    filter: box0.filter,
    backdropFilter: box0.backdropFilter,
    fontVariantNumeric: box0.fontVariantNumeric,
    fontStyle: box0.fontStyle,
    textStroke: box0.textStroke,
    textFillColor: box0.textFillColor,
    backgroundLayers: box0.backgroundLayers,
    animation: serializeAnimationShorthand(anim0.animations),
    transition: serializeTransitionShorthand(anim0.transitions),
  };
  assert.equal(raw.animation, 'fade 1s ease-in 2');
  assert.equal(typeof raw.transition, 'string');
  assert.match(raw.transition, /^opacity 0\.2\d*s$/, 'transition serializes opacity .2s (f32 channel)');
  assert.deepEqual(validateBoxExtrasRecord(raw, { strict: true }), { ok: true, errors: [] });
  assert.deepEqual(validateTextStrokeRecord(raw.textStroke, { strict: true }), { ok: true, errors: [] });
  const normalized = normalizeBoxExtras(raw);
  assert.equal(Object.prototype.hasOwnProperty.call(normalized, 'textStroke'), true, 'M625: normalizeBoxExtras preserves textStroke');
  assert.equal(normalized.textStroke.width, raw.textStroke.width);
  assert.deepEqual(normalized.textStroke.color, [raw.textStroke.color.r, raw.textStroke.color.g, raw.textStroke.color.b, raw.textStroke.color.a], 'normalized stroke color is the array form');
  assert.equal(normalized.animation, raw.animation);
  assert.equal(normalized.transition, raw.transition);
  assert.equal(Object.prototype.hasOwnProperty.call(normalized, 'backgroundLayers'), true, 'normalizeBoxExtras always carries backgroundLayers');
  assert.equal(Object.prototype.hasOwnProperty.call(normalized, 'fontStyle'), false, 'normalizeBoxExtras still drops fontStyle (contract tolerates absence)');
  assert.deepEqual(validateBoxExtrasRecord(normalized, { strict: true }), { ok: true, errors: [] });
  assert.deepEqual(validateTextStrokeRecord(normalized.textStroke, { strict: true }), { ok: true, errors: [] });
  // normalizeBoxExtras drops structured objects to null; BoxExtras contract matches that kept shape
  const objectForm = { animation: { name: 'fade', duration: 1 }, transition: { duration: 1 } };
  assert.equal(normalizeBoxExtras(objectForm).animation, null);
  assert.equal(normalizeBoxExtras(objectForm).transition, null);
  assert.equal(validateBoxExtrasRecord(objectForm).ok, false);
  const box1 = resolver.getComputedBox(nodes[1]);
  const anim1 = resolver.getAnimationStyle(nodes[1]);
  assert.equal(anim1.animations.name, 'spin');
  assert.equal(anim1.animations.duration, 2);
  assert.equal(anim1.animations.timingFunction, 'linear');
  assert.equal(anim1.animations.iterationCount, 'infinite');
  assert.deepEqual(
    validateBoxExtrasRecord({ animation: serializeAnimationShorthand(anim1.animations) }, { strict: true }),
    { ok: true, errors: [] },
  );
  assert.ok(box1, 'second node computed box present');
});

test('real kernel fontStyle variants validate in strict mode (M620)', () => {
  const { resolver, nodes } = resolveWithRules([
    { selector: '.c0', declarations: { 'font-style': 'italic', 'transform-origin': 'left top' } },
    { selector: '.c1', declarations: { 'font-style': 'oblique 20deg' } },
    { selector: '.c2', declarations: { 'font-style': 'normal' } },
  ]);
  const italic = resolver.getComputedBox(nodes[0]);
  assert.equal(italic.fontStyle, 'italic');
  assert.deepEqual(italic.transformOrigin, { x: '0%', y: '0%', z: null });
  assert.deepEqual(validateBoxExtrasRecord({ fontStyle: italic.fontStyle, transformOrigin: italic.transformOrigin }, { strict: true }), { ok: true, errors: [] });
  const oblique = resolver.getComputedBox(nodes[1]);
  assert.equal(oblique.fontStyle, 'oblique', 'oblique <angle> normalizes to oblique at the producer');
  assert.deepEqual(validateBoxExtrasRecord({ fontStyle: oblique.fontStyle }, { strict: true }), { ok: true, errors: [] });
  const normal = resolver.getComputedBox(nodes[2]);
  assert.equal(normal.fontStyle, 'normal');
  assert.deepEqual(validateBoxExtrasRecord({ fontStyle: normal.fontStyle }, { strict: true }), { ok: true, errors: [] });
});

test('plain-object boundary: Map/Date/Set/class instances rejected, null-prototype objects accepted', () => {
  const classInstance = new (class Record { constructor() { this.width = 1; this.color = { r: 0, g: 0, b: 0, a: 1 }; } })();
  const nonRecords = [new Map(), new Date(), new Set(), classInstance, /re/];
  for (const value of nonRecords) {
    for (const fn of ALL_VALIDATORS) {
      const r = fn(value);
      assert.equal(r.ok, false, `${fn.name} must reject ${Object.prototype.toString.call(value)}`);
      assert.ok(r.errors.length > 0);
    }
  }
  const nullProto = (obj) => Object.assign(Object.create(null), obj);
  const stroke = nullProto({ width: 1, color: nullProto({ r: 0, g: 0.5, b: 1, a: 1 }) });
  assert.equal(validateTextStrokeRecord(stroke, { strict: true }).ok, true);
  assert.equal(validateAnimationRecord(nullProto({ name: 'fade', duration: 1 }), { strict: true }).ok, true);
  assert.equal(validateTransitionRecord(nullProto({ property: 'opacity', duration: 0.2 }), { strict: true }).ok, true);
  assert.equal(validateTransformOriginRecord(nullProto({ x: 0, y: 0 }), { strict: true }).ok, true);
  assert.equal(validateGridStyleRecord(nullProto({ templateColumns: [{ type: 'fr', value: 1 }] }), { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord(nullProto({ animation: 'fade 1s', textStroke: stroke }), { strict: true }).ok, true);
  // Map/Date nested in otherwise valid records are rejected too
  assert.equal(validateTextStrokeRecord({ width: 1, color: new Map() }).ok, false);
  assert.equal(validateGridStyleRecord({ templateColumns: new Map() }).ok, false);
});

test('validators never throw on hostile inputs and report structured errors', () => {
  const hostile = [
    null, undefined, 0, NaN, '', 'x', true, 10n, [], [1], Symbol('s'), () => null,
    new Map(), new Date(), new Set(), new (class {})('x'),
    { width: Symbol('w') }, { width: Object.create(null), color: { r: 0, g: 0, b: 0, a: 1 } },
    { x: Object.create(null), y: 0 }, { templateColumns: [{ type: 'length', unit: null, value: Object.create(null) }] },
  ];
  for (const fn of ALL_VALIDATORS) {
    for (const input of hostile) {
      for (const options of [undefined, { strict: true }]) {
        const r = fn(input, options);
        assert.equal(typeof r.ok, 'boolean', `${fn.name}(${String(typeof input)}) must return a result`);
        assert.ok(Array.isArray(r.errors));
        for (const e of r.errors) assert.equal(typeof e, 'string');
        if (!r.ok) assert.ok(r.errors.length > 0, `${fn.name} failure must carry an error`);
      }
    }
  }
});

test('validators survive throwing getters, throwing proxies, revoked proxies and hostile options', () => {
  const getterBomb = { color: { r: 0, g: 0, b: 0, a: 1 } };
  Object.defineProperty(getterBomb, 'width', { enumerable: true, get() { throw new Error('boom'); } });
  for (const options of [undefined, { strict: true }]) {
    const r = validateTextStrokeRecord(getterBomb, options);
    assert.equal(r.ok, false);
    assert.match(r.errors.join(' '), /could not be read/);
  }
  const colorBomb = { width: 1, color: { r: 0, g: 0, b: 0 } };
  Object.defineProperty(colorBomb.color, 'a', { enumerable: true, get() { throw new Error('boom'); } });
  assert.equal(validateTextStrokeRecord(colorBomb, { strict: true }).ok, false);
  const strictBomb = {};
  Object.defineProperty(strictBomb, 'strict', { get() { throw new Error('opts'); } });
  assert.equal(validateTextStrokeRecord({ width: 1, color: { r: 0, g: 0, b: 0, a: 1 } }, strictBomb).ok, true, 'throwing strict option falls back to non-strict');

  const ownKeysBomb = new Proxy({}, {
    getPrototypeOf() { return Object.prototype; },
    get() { throw new Error('get'); },
    ownKeys() { throw new Error('ownKeys'); },
  });
  for (const fn of ALL_VALIDATORS) {
    const r = fn(ownKeysBomb, { strict: true });
    assert.equal(typeof r.ok, 'boolean');
    assert.equal(r.ok, false);
    assert.ok(r.errors.length > 0);
  }
  const protoBomb = new Proxy({}, { getPrototypeOf() { throw new Error('proto'); } });
  for (const fn of ALL_VALIDATORS) {
    const r = fn(protoBomb);
    assert.equal(r.ok, false);
  }
  const { proxy: revoked, revoke } = Proxy.revocable({}, {});
  revoke();
  for (const fn of ALL_VALIDATORS) {
    for (const input of [revoked, [revoked], { templateColumns: revoked }, { name: revoked }]) {
      const r = fn(input, { strict: true });
      assert.equal(typeof r.ok, 'boolean', `${fn.name} must not throw on revoked proxies`);
      assert.ok(Array.isArray(r.errors));
    }
  }
  const arrayBomb = new Proxy([{ type: 'auto' }], {
    get(target, key) {
      if (key === '0') throw new Error('index');
      return Reflect.get(target, key);
    },
  });
  const gridResult = validateGridStyleRecord({ templateColumns: arrayBomb });
  assert.equal(gridResult.ok, false);
  assert.match(gridResult.errors.join(' '), /could not be read/);
  const arrayGetterBomb = new Proxy([{ type: 'auto' }], {
    get(target, key) {
      if (key === 'length') throw new Error('len');
      return Reflect.get(target, key);
    },
  });
  const lenResult = validateGridStyleRecord({ templateColumns: arrayGetterBomb });
  assert.equal(lenResult.ok, false);
  assert.equal(typeof lenResult.ok, 'boolean');
});

test('cyclic and deeply nested grid tracks are rejected without recursion overflow', () => {
  const cyclicMinmax = { type: 'minmax' };
  cyclicMinmax.min = cyclicMinmax;
  cyclicMinmax.max = { type: 'auto' };
  const cyclicResult = validateGridStyleRecord({ templateColumns: [cyclicMinmax] });
  assert.equal(cyclicResult.ok, false);
  assert.match(cyclicResult.errors.join(' '), /cyclic/);

  const cyclicRepeat = { type: 'repeat', count: 2, tracks: [] };
  cyclicRepeat.tracks.push(cyclicRepeat);
  const repeatResult = validateGridStyleRecord({ templateColumns: [cyclicRepeat] });
  assert.equal(repeatResult.ok, false);
  assert.match(repeatResult.errors.join(' '), /cyclic/);

  let deep = { type: 'length', unit: 'px', value: 1 };
  for (let i = 0; i < 64; i += 1) deep = { type: 'minmax', min: { type: 'length', unit: 'px', value: 1 }, max: deep };
  const deepResult = validateGridStyleRecord({ templateColumns: [deep] });
  assert.equal(deepResult.ok, false);
  assert.match(deepResult.errors.join(' '), /nesting depth/);

  const sparse = [];
  sparse.length = 100000;
  const sparseResult = validateGridStyleRecord({ templateColumns: sparse });
  assert.equal(sparseResult.ok, false);
  assert.match(sparseResult.errors.join(' '), /exceeding the supported limit/);

  const hugeExpression = `calc(${'('.repeat(3000)}10px${')'.repeat(3000)})`;
  const exprResult = validateGridStyleRecord({ templateColumns: [{ type: 'length', unit: 'calc', value: 0, expression: hugeExpression }] });
  assert.equal(exprResult.ok, false);
  assert.match(exprResult.errors.join(' '), /valid CSS math expression/);
});

test('validators are pure: inputs are not mutated', () => {
  const stroke = { width: 1, color: { r: 0, g: 0, b: 0, a: 1 } };
  const grid = { templateColumns: [{ type: 'fr', value: 1 }], autoFlow: 'row' };
  const animation = { name: 'fade', duration: 1, delay: 0 };
  const origin = { x: 10, y: 20 };
  const before = JSON.stringify([stroke, grid, animation, origin]);
  validateTextStrokeRecord(stroke, { strict: true });
  validateGridStyleRecord(grid, { strict: true });
  validateAnimationRecord(animation, { strict: true });
  validateTransitionRecord({ property: 'opacity', duration: 1 }, { strict: true });
  validateTransformOriginRecord(origin, { strict: true });
  validateBoxExtrasRecord({ textStroke: stroke, animation: 'fade 1s', transformOrigin: origin });
  assert.equal(JSON.stringify([stroke, grid, animation, origin]), before);
});

test('1000+ mixed records validate in linear time (anti-quadratic guard)', () => {
  const records = [];
  for (let i = 0; i < 600; i += 1) {
    records.push({ width: i % 3, color: { r: 0, g: 0.5, b: 1, a: 1 } });
  }
  for (let i = 0; i < 600; i += 1) {
    records.push({ templateColumns: [{ type: 'fr', value: 1 }, { type: 'length', unit: 'px', value: i }] });
  }
  const start = performance.now();
  let okCount = 0;
  for (const rec of records) {
    const fn = 'width' in rec ? validateTextStrokeRecord : validateGridStyleRecord;
    if (fn(rec).ok) okCount += 1;
  }
  const elapsed = performance.now() - start;
  assert.equal(okCount, records.length);
  assert.ok(elapsed < 2000, `1200 records took ${elapsed.toFixed(1)}ms; quadratic blow-up suspected`);
});

test('validateSideRecordContracts covers negative branches and validateAllContracts stays green', () => {
  assert.deepEqual(validateSideRecordContracts(), { ok: true, errors: [] });
  const check = (overrides, pattern) => {
    const r = validateSideRecordContracts(overrides);
    assert.equal(r.ok, false, `overrides ${JSON.stringify(Object.keys(overrides))} must fail`);
    assert.match(r.errors.join(' '), pattern);
  };
  check({ fields: { GRID_STYLE_FIELDS: 'not-an-array' } }, /GRID_STYLE_FIELDS must be an array/);
  check({ fields: { TEXT_STROKE_FIELDS: ['width', 'width'] } }, /TEXT_STROKE_FIELDS has duplicate field names/);
  check({ fields: { ANIMATION_FIELDS: ['name', ''] } }, /ANIMATION_FIELDS has a non-string or empty field name/);
  check({ boxExtrasFields: ['objectFit'] }, /BOX_EXTRAS_FIELDS must declare textStroke/);
  check({ boxExtrasFields: ['textStroke', 'animation'] }, /BOX_EXTRAS_FIELDS must declare transition/);
  check({ boxExtrasFields: ['textStroke', 'animation', 'transition'] }, /BOX_EXTRAS_FIELDS must declare fontStyle/);
  check({ boxExtrasFields: ['textStroke', 'animation', 'transition', 'fontStyle'] }, /BOX_EXTRAS_FIELDS must declare backgroundLayers/);
  check({ transformOriginSlot: 'origin' }, /TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD must be the additive/);
  check({ boxExtrasFields: [...BOX_EXTRAS_FIELDS, 'transformOrigin'] }, /TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD must be the additive/);
  check({ fields: { TRANSITION_FIELDS: ['duration', 'delay', 'timingFunction'] } }, /TRANSITION_FIELDS must include property/);
  check({ fields: { TRANSITION_FIELDS: ['property', 'duration', 'bogus'] } }, /TRANSITION_FIELDS\.bogus must be shared with ANIMATION_FIELDS/);
  const kindNames = { ...GRID_TRACK_KIND_NAMES };
  delete kindNames['line-names'];
  check({ trackKindNames: kindNames }, /GRID_TRACK_KIND_NAMES must map GRID_TRACK_KIND 1:1/);
  const missingExpected = { ...GRID_TRACK_KIND_NAMES };
  delete missingExpected['line-names'];
  missingExpected.line_names = GRID_TRACK_KIND.LINE_NAMES;
  check({ trackKindNames: missingExpected }, /GRID_TRACK_KIND_NAMES missing line-names/);
  const swapped = { ...GRID_TRACK_KIND_NAMES, fr: GRID_TRACK_KIND.LENGTH, length: GRID_TRACK_KIND.FR };
  check({ trackKindNames: swapped }, /GRID_TRACK_KIND_NAMES\.fr does not match GRID_TRACK_KIND\.FR/);
  for (const fnName of ['validateTextStrokeRecord', 'validateAnimationRecord', 'validateTransitionRecord', 'validateTransformOriginRecord', 'validateGridStyleRecord', 'validateBoxExtrasRecord']) {
    const r = validateSideRecordContracts({ validators: { [fnName]: () => ({ ok: false, errors: ['injected'] }) } });
    assert.equal(r.ok, false);
    assert.match(r.errors.join(' '), new RegExp(`${fnName} rejects`));
  }
  const throwing = validateSideRecordContracts({ validators: { validateTransitionRecord: () => { throw new Error('boom'); } } });
  assert.equal(throwing.ok, false);
  assert.match(throwing.errors.join(' '), /validateTransitionRecord rejects TRANSITION_DEFAULT in strict mode/);
  const nullResult = validateSideRecordContracts({ validators: { validateBoxExtrasRecord: () => null } });
  assert.equal(nullResult.ok, false);
  assert.match(nullResult.errors.join(' '), /validateBoxExtrasRecord rejects its canonical verbatim-string shape/);
  assert.equal(air.validateAllContracts().ok, true);
});

test('side-record validators are reachable from the barrel and StyleRecord v2 contract is untouched', () => {
  assert.equal(typeof air.validateTextStrokeRecord, 'function');
  assert.equal(typeof air.validateGridStyleRecord, 'function');
  assert.equal(typeof air.validateTransformOriginRecord, 'function');
  assert.equal(typeof air.validateAnimationRecord, 'function');
  assert.equal(typeof air.validateTransitionRecord, 'function');
  assert.equal(typeof air.validateBoxExtrasRecord, 'function');
  assert.equal(typeof air.validateSideRecordContracts, 'function');
  assert.equal('STYLE_STRIDE_U32' in air, false, 'v1 80-word stride retired (M513); side records are additive');
  assert.equal('createStyleRecord' in air, false);
  const row = encodeStyleRecordV2({ width: 40 });
  assert.equal(row.length, STYLE_RECORD_V2_STRIDE_WORDS);
  assert.equal(row.byteLength, 512);
  assert.equal(air.validateAllContracts().ok, true);
});

test('textStroke array color form from normalizeBoxExtras validates strictly (M652)', () => {
  assert.deepEqual(validateTextStrokeRecord({ width: 2, color: [1, 0, 0, 1] }, { strict: true }), { ok: true, errors: [] });
  assert.deepEqual(validateTextStrokeRecord({ width: 2, color: [1, 0, 0] }, { strict: true }), { ok: true, errors: [] });
  for (const bad of [[1, 0], [1, 0, 0, 1, 0], [1, 0, 0, 2], [1, 0, 0, -0.1], ['1', 0, 0, 1], [NaN, 0, 0, 1], [Infinity, 0, 0, 1]]) {
    assert.equal(validateTextStrokeRecord({ width: 1, color: bad }).ok, false, `array color ${JSON.stringify(bad)} must reject`);
  }
  const bomb = [0, 0, 0, 1];
  Object.defineProperty(bomb, '1', { enumerable: true, get() { throw new Error('boom'); } });
  assert.equal(validateTextStrokeRecord({ width: 1, color: bomb }).ok, false, 'throwing array channel getter must not throw');
  assert.equal(validateBoxExtrasRecord({ textStroke: { width: 1, color: [0.5, 0, 1, 0.25] } }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({ textStroke: { width: 1, color: [0.5, 0] } }).ok, false);
  assert.equal(validateTextStrokeRecord({ width: 1, color: [1, 0, 0, 1] }).ok, true, 'array color (normalized producer form) accepted (M652)');
});

test('contract animation/transition defaults match producer shapes and serialize (M652)', () => {
  assert.deepEqual({ ...ANIMATION_DEFAULT }, parseAnimationShorthand('none'));
  assert.deepEqual({ ...TRANSITION_DEFAULT }, parseTransitionShorthand('all'), 'transition default shape (none keeps property:none per producer)');
  assert.equal(serializeAnimationShorthand(ANIMATION_DEFAULT), 'none');
  assert.equal(serializeTransitionShorthand(TRANSITION_DEFAULT), 'all');
  assert.equal(validateAnimationRecord(ANIMATION_DEFAULT, { strict: true }).ok, true);
  assert.equal(validateTransitionRecord(TRANSITION_DEFAULT, { strict: true }).ok, true);
  const allNull = { name: null, duration: null, delay: null, timingFunction: null, iterationCount: null, direction: null, fillMode: null, playState: null };
  assert.equal(validateAnimationRecord(allNull, { strict: true }).ok, true, 'all-null partial record stays accepted (back-compat)');
});

test('linear() stop grammar and animation name ident checks (M652)', () => {
  for (const bad of ['linear(0,,1)', 'linear(,)', 'linear(0 0%,)', 'linear(0)', 'linear(foo, bar)', 'linear(0, 1,)']) {
    assert.equal(validateTransitionRecord({ property: 'opacity', timingFunction: bad }).ok, false, `${bad} must reject`);
  }
  assert.equal(parseTransitionLonghands({ 'transition-timing-function': 'linear(0,,1)', 'transition-property': 'opacity' }), null, 'producer also rejects empty stops (probed)');
  for (const good of ['linear(0, 1)', 'linear(0 0%, 0.5 50%, 1 100%)']) {
    assert.equal(validateTransitionRecord({ property: 'opacity', timingFunction: good }).ok, true, `${good} must accept`);
  }
  for (const badName of ['', '123abc', '--x', 'a b', 'fade!']) {
    assert.equal(validateAnimationRecord({ name: badName }).ok, false, `name ${JSON.stringify(badName)} must reject`);
  }
  for (const goodName of ['fade', '-webkit-fade', 'my_anim-1', 'both']) {
    assert.equal(validateAnimationRecord({ name: goodName }).ok, true, `name ${goodName} must accept`);
  }
  assert.equal(validateAnimationRecord({ name: null }).ok, true);
});

test('boxExtras backgroundLayers layer shape and kind-carrier conflicts (M724)', () => {
  const conicLayer = { type: 'gradient', gradient: { type: 'conic', angle: null, stops: [] } };
  const adaptedLayer = { type: 'conic-gradient', gradient: { type: 'conic', stops: [] } };
  assert.equal(validateBoxExtrasRecord({ backgroundLayers: [conicLayer] }, { strict: true }).ok, true, 'conic metadata itself is a legal layer shape');
  assert.equal(validateBoxExtrasRecord({ backgroundLayers: [adaptedLayer] }, { strict: true }).ok, true, 'assembly unsupported marker is a legal layer shape');
  assert.equal(validateBoxExtrasRecord({ backgroundLayers: [{ type: 'url', url: 'a.png' }] }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({ backgroundLayers: null }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({ backgroundLayers: [] }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({ backgroundLayers: [{ type: 'gradient', gradient: { kind: 'radial' } }] }, { strict: true }).ok, true, 'kind-only carrier is legal');
  assert.equal(validateBoxExtrasRecord({ backgroundLayers: [{ type: 'gradient', gradient: { type: 'conic', kind: 'conic' } }] }, { strict: true }).ok, true, 'agreeing carriers are legal');

  for (const bad of [
    { backgroundLayers: [{ type: 'gradient', gradient: { type: 'linear', kind: 'conic' } }] },
    { backgroundLayers: [{ type: 'gradient', gradient: { type: 'conic', kind: 'linear' } }] },
    { backgroundLayers: [{ type: 'gradient', gradient: null }] },
    { backgroundLayers: [{ type: 123 }] },
    { backgroundLayers: [{ type: 'url', url: '' }] },
    { backgroundLayers: 'nope' },
    { backgroundLayers: [42] },
  ]) {
    const r = validateBoxExtrasRecord(bad, { strict: true });
    assert.equal(r.ok, false, `${JSON.stringify(bad)} must reject`);
    assert.match(r.errors.join(' '), /backgroundLayers/);
  }

  const hostile = { backgroundLayers: [{ get type() { throw new Error('boom'); } }] };
  assert.equal(validateBoxExtrasRecord(hostile).ok, false, 'throwing layer getter yields a structured error, never a throw');
  const hostileKind = { backgroundLayers: [{ type: 'gradient', gradient: { get kind() { throw new Error('boom-kind'); } } }] };
  assert.equal(validateBoxExtrasRecord(hostileKind).ok, false);
});
