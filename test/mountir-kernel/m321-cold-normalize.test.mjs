// M321: cold normalize hot-path optimizations (interval binary search +
// layout-only pass1 + nodeById target lookup + ordered normalizeNode field
// evaluation) must keep outputs and error contracts byte-identical. Pins
// canonical shas captured pre-M321 (base 5236e7d, Node v24.15.0) plus
// structural teeth:
//  - computeFieldLayout must not build default views (typed-array count);
//  - node text is converted once and falsy non-undefined text keeps maxChars 1;
//  - explicit-offset overlap errors name the later-declared field exactly as
//    the pre-M321 scan did, including adjacency and hole-filling placements;
//  - an auto field declared before a same-type explicit field allocates from
//    the lower declaration-order watermark (pre-M321 nextFree sequence),
//    pinned directly and via a 300-case random property test against a copy
//    of the pre-M321 layout algorithm;
//  - falsy non-undefined node text (null/false/NaN/0/'') keeps maxChars 1;
//  - scissorId validation/error precedence and getter read order match the
//    pre-M321 object literal, with color-ish props and text read once.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import {
  normalizeTemplateDescriptor,
  computeFieldLayout,
  validateFieldValue,
  FIELD_TYPES,
  FIELD_SIZES,
  FIELD_ALIGN,
  MAX_BLOCK_BYTES,
} from '../../src/runtime/templates.mjs';
import { createFullSceneBundle, createHudBundle, createDeckBundle } from '../../prototypes/mountir/presets.mjs';

function canon(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Map) return { __map: [...value.entries()].map(([k, v]) => [k, canon(v, seen)]) };
  if (value instanceof Set) return { __set: [...value].sort() };
  if (ArrayBuffer.isView(value)) return { __tv: value.constructor.name, arr: Array.from(value) };
  if (Array.isArray(value)) return value.map((x) => canon(x, seen));
  if (seen.has(value)) return '__cycle__';
  seen.add(value);
  const out = {};
  for (const k of Object.keys(value).sort()) out[k] = canon(value[k], seen);
  seen.delete(value);
  return out;
}
const sha = (v) => createHash('sha256').update(JSON.stringify(canon(v))).digest('hex');

// Pre-M321 canonical shas (captured 2026-12-26, Node v24.15.0, wt-321 base
// 5236e7d). If any of these change, the M321 optimization changed output —
// investigate, do not just re-pin.
const GOLDEN = {
  fullScene: '89d26bd6b63ec649b3a7271d80e62d45e04c36ba5bff8a9defe1e3f849f576b7',
  hud: '708adfbc280cc05bd17fa9843b12f1cd31dc3c04d60e5d66fc3de637fbc05fab',
  deck: 'bdd7ea53a27ff5daabeef0e4270e3eeaee1aae6ee7f4458139c1614547fb6d12',
  rich: '69d26794040dfae9f17ee3d35d754c610f54d6b9c1c4a578c38d085ef931afe7',
};

function richDescriptor() {
  return {
    templateId: 't.rich', componentShapeKey: 's.rich', skeletonElementCount: 3,
    fields: [
      { name: 'a', type: 'f32', default: 0 }, { name: 'b', type: 'f32', default: 1 },
      { name: 'c', type: 'f32', default: 2.5 }, { name: 'sv', type: 'u32', default: 3 },
      { name: 'uu', type: 'u16', default: 7 }, { name: 'bb', type: 'u8', default: 9 },
      { name: 'ii', type: 'i32', default: -2 },
    ],
    slots: [
      { name: 't1', type: 'text', fieldName: 'a', intrinsicWidthIsolation: true },
      { name: 'p', type: 'progress', fieldName: 'b' },
      { name: 'st', type: 'state', fieldName: 'sv', statePatch: { stateCount: 3, patchesPerState: [[[0, 'f32', 1], [4, 'f32', 2]], [[28, 'u32', 1]], [[8, 'f32', 3]]] } },
      { name: 'v', type: 'visibility' },
      { name: 'im', type: 'image' },
    ],
  };
}

function explicitDescriptor() {
  return {
    templateId: 't.explicit', componentShapeKey: 's.explicit', skeletonElementCount: 2,
    fields: [
      { name: 'rect.x0', type: 'f32', default: 5, byteOffset: 0 },
      { name: 'e1', type: 'f32', default: 0.5, byteOffset: 24 },
      { name: 'e2', type: 'f32', default: 1.5, byteOffset: 4 },
      { name: 'e3', type: 'u32', default: 9, byteOffset: 16 },
      { name: 'e4', type: 'u16', default: 3, byteOffset: 6 },
      { name: 'e5', type: 'u8', default: 2, byteOffset: 12 },
      { name: 'free', type: 'f32', default: 7 },
    ],
    slots: [
      { name: 't0', type: 'text', fieldName: 'e2', intrinsicWidthIsolation: true },
      { name: 'st', type: 'state', fieldName: 'e3', statePatch: { stateCount: 2, patchesPerState: [[[4, 'f32', 1]], [[24, 'f32', 2]]] } },
      { name: 'v0', type: 'visibility', fieldName: 'visibleFlag' },
    ],
  };
}

test('M321: normalize outputs stay canonical-identical (presets + rich)', () => {
  assert.equal(sha(normalizeBundle(createFullSceneBundle())), GOLDEN.fullScene);
  assert.equal(sha(normalizeBundle(createHudBundle())), GOLDEN.hud);
  assert.equal(sha(normalizeBundle(createDeckBundle())), GOLDEN.deck);
  assert.equal(sha(normalizeTemplateDescriptor(richDescriptor())), GOLDEN.rich);
});

test('M321: explicit-offset layout (holes, conventional override, free fill) identical', () => {
  const desc = explicitDescriptor();
  const layout = computeFieldLayout(desc.fields, desc.templateId);
  const full = normalizeTemplateDescriptor(desc);
  // Layout-only pass must agree with the full normalize on every offset.
  for (const f of full.fields) {
    const g = layout.fieldMap.get(f.name);
    assert.equal(g.offset, f.offset, `${f.name}.offset`);
    assert.equal(g.blockOffset, f.blockOffset, `${f.name}.blockOffset`);
    assert.equal(g.index, f.index, `${f.name}.index`);
    assert.equal(g.default, f.default, `${f.name}.default`);
  }
  assert.equal(layout.blockBytes, full.blockBytes);
  // e2 sits at byteOffset 4, e1 at 24; the free f32 field goes after the
  // highest explicit f32 end (nextFreeByType), i.e. offset 28.
  assert.equal(full.fieldMap.get('e2').offset, 4);
  assert.equal(full.fieldMap.get('e1').offset, 24);
  assert.equal(full.fieldMap.get('free').offset, 28);
  // No mutation of caller descriptor in either path.
  assert.deepEqual(desc.fields.map((f) => f.name), ['rect.x0', 'e1', 'e2', 'e3', 'e4', 'e5', 'free']);
  assert.ok(desc.fields.every((f) => !('offset' in f)), 'caller field objects untouched');
});

test('M321: explicit overlap error names the later-declared field (pre-M321 scan order)', () => {
  const mk = (fields) => ({ templateId: 't.ov', componentShapeKey: 's.ov', skeletonElementCount: 0, slots: [], fields });
  // third field overlaps the first: error must name the third.
  assert.throws(
    () => normalizeTemplateDescriptor(mk([
      { name: 'a', type: 'f32', default: 0, byteOffset: 8 },
      { name: 'b', type: 'f32', default: 0, byteOffset: 20 },
      { name: 'c', type: 'f32', default: 0, byteOffset: 8 },
    ])),
    /field 'c': explicit offset 8 overlaps/,
  );
  // second field overlaps the first even though a later field is also bad:
  // the scan hits 'b' first.
  assert.throws(
    () => normalizeTemplateDescriptor(mk([
      { name: 'a', type: 'f32', default: 0, byteOffset: 0 },
      { name: 'b', type: 'f32', default: 0, byteOffset: 2 - 2 },
      { name: 'c', type: 'f32', default: 0, byteOffset: 0 },
    ])),
    /field 'b': explicit offset 0 overlaps/,
  );
  // Adjacent intervals [0,4) and [4,8) do not overlap; straddling does.
  const ok = normalizeTemplateDescriptor(mk([
    { name: 'a', type: 'u32', default: 0, byteOffset: 0 },
    { name: 'b', type: 'u32', default: 0, byteOffset: 4 },
  ]));
  assert.equal(ok.fieldMap.get('b').offset, 4);
  // Misaligned explicit offsets are rejected during field parsing, before
  // the overlap scan (same message as pre-M321).
  assert.throws(
    () => normalizeTemplateDescriptor(mk([
      { name: 'a', type: 'u16', default: 0, byteOffset: 0 },
      { name: 'b', type: 'u16', default: 0, byteOffset: 2 },
      { name: 'c', type: 'u16', default: 0, byteOffset: 1 },
    ])),
    /field 'c': byte offset 1 is not 2-byte aligned for u16/,
  );
  // Same-size same-type intervals only overlap at identical starts; a start
  // between two neighbours ([8,12) vs [4,8) and [12,16)) is adjacent, legal.
  const gap = normalizeTemplateDescriptor(mk([
    { name: 'a', type: 'f32', default: 0, byteOffset: 4 },
    { name: 'b', type: 'f32', default: 0, byteOffset: 12 },
    { name: 'c', type: 'f32', default: 0, byteOffset: 8 },
  ]));
  assert.equal(gap.fieldMap.get('c').offset, 8);
  // A different-size field can straddle: u16 [6,8) crosses the f32 boundary
  // only within its own type list (u16), here [6,8) vs [4,8) u32 is legal
  // because types are laid out independently; same-type straddle throws.
  // A start inside a previous interval (aligned) overlaps within its type.
  assert.throws(
    () => normalizeTemplateDescriptor(mk([
      { name: 'a', type: 'u32', default: 0, byteOffset: 0 },
      { name: 'b', type: 'u32', default: 0, byteOffset: 0 },
    ])),
    /field 'b': explicit offset 0 overlaps/,
  );
});

test('M321: computeFieldLayout builds no default views; normalizeTemplateDescriptor builds exactly five', () => {
  const TYPED = ['Float32Array', 'Uint32Array', 'Int32Array', 'Uint16Array', 'Uint8Array'];
  function count(run) {
    const originals = new Map();
    for (const name of TYPED) originals.set(name, globalThis[name]);
    let n = 0;
    for (const [name, Original] of originals) {
      const Wrapped = function (...args) { n += 1; return Reflect.construct(Original, args, Original); };
      Object.setPrototypeOf(Wrapped, Original);
      Wrapped.prototype = Original.prototype;
      globalThis[name] = Wrapped;
    }
    try { const r = run(); return { n, r }; }
    finally { for (const [name, Original] of originals) globalThis[name] = Original; }
  }
  const desc = richDescriptor();
  // Warm first so later counts are not polluted by lazy compilation paths.
  computeFieldLayout(desc.fields, desc.templateId);
  normalizeTemplateDescriptor(desc);
  const layout = count(() => computeFieldLayout(desc.fields, desc.templateId));
  assert.equal(layout.n, 0, `computeFieldLayout constructed ${layout.n} typed arrays; layout-only pass must build none (pre-M321 pass1 built a full descriptor incl. 5 views + slot metadata)`);
  const full = count(() => normalizeTemplateDescriptor(desc));
  assert.equal(full.n, 5, `normalizeTemplateDescriptor constructed ${full.n} typed arrays; expected exactly the 5 default views`);
  assert.equal(sha(full.r), GOLDEN.rich);
});

test('M321: node text converted exactly once (maxChars derives from the converted string)', () => {
  let conversions = 0;
  const node = { id: 'n0', kind: 'text', box: [0, 0, 10, 10] };
  Object.defineProperty(node, 'text', {
    enumerable: true,
    get() { conversions += 1; return 12345; },
  });
  const bundle = normalizeBundle({ templates: [{ name: 'e', nodes: [node] }] });
  assert.equal(conversions, 1, `text getter fired ${conversions} times; pre-M321 converted String(raw.text) twice (text + maxChars)`);
  const out = bundle.templates.e.nodes[0];
  assert.equal(out.text, '12345');
  assert.equal(out.maxChars, 5);
});

test('M321: node error messages unchanged (lazy labels must not alter text)', () => {
  const bad = (nodes, pattern) => assert.throws(
    () => normalizeBundle({ templates: [{ name: 'e', nodes }] }),
    pattern,
  );
  bad([{ id: 'n', kind: 'rect', box: [0, 0, 1, 1], opacity: NaN }], /node 'n' opacity: expected finite number, got NaN/);
  bad([{ id: 'n', kind: 'rect', box: [0, 0, 1, 1], color: [0, 0, 'x', 1] }], /node 'n' color\[2\]: expected finite number, got x/);
  bad([{ id: 'n', kind: 'rect', box: [0, 0, 1, 1], trackColor: [0, 0, 1, Infinity] }], /node 'n' trackColor\[3\]: expected finite number, got Infinity/);
  bad([{ id: 'n', kind: 'progress', box: [0, 0, 1, 1], progress: 2 }], /node 'n' progress must be in \[0,1\]/);
  bad([{ id: 'n', kind: 'triangle', box: [0, 0, 1, 1] }], /unsupported kind 'triangle'/);
  // First-bad-value wins in field order, exactly as the pre-M321 literal did:
  // color is validated before opacity even when both are bad.
  bad([{ id: 'n', kind: 'rect', box: [0, 0, 1, 1], opacity: NaN, color: [0, 0, 'x', 1] }], /node 'n' color\[2\]/);
});

test('M321: state target resolution + duplicate errors unchanged', () => {
  assert.throws(
    () => normalizeBundle({
      templates: [{
        name: 'e',
        nodes: [{
          id: 'bg', kind: 'rect', box: [0, 0, 9, 9],
          slots: [{ name: 's', type: 'state', initial: 0, targets: [{ kind: 'color', node: 'ghost', states: [[1, 1, 1, 1]] }] }],
        }],
      }],
    }),
    /state slot 's' target references unknown node 'ghost'/,
  );
  assert.throws(
    () => normalizeBundle({
      templates: [{
        name: 'e',
        nodes: [
          { id: 'n', kind: 'rect', box: [0, 0, 1, 1] },
          { id: 'n', kind: 'rect', box: [0, 0, 1, 1] },
        ],
      }],
    }),
    /duplicate node id 'n'/,
  );
});

test('M321: inherited/null-prototype/getter field inputs keep pre-M321 behavior', () => {
  // Inherited `default` must not satisfy the own-property check.
  const inherited = Object.create({ default: 3 });
  inherited.name = 'x'; inherited.type = 'f32';
  assert.throws(
    () => normalizeTemplateDescriptor({
      templateId: 't.inh', componentShapeKey: 's.inh', skeletonElementCount: 0, slots: [], fields: [inherited],
    }),
    /field 'x': missing default value/,
  );
  // Null-prototype field object with own props normalizes fine.
  const np = Object.create(null);
  np.name = 'x'; np.type = 'f32'; np.default = 4;
  const t = normalizeTemplateDescriptor({
    templateId: 't.np', componentShapeKey: 's.np', skeletonElementCount: 0, slots: [], fields: [np],
  });
  assert.equal(t.fieldMap.get('x').default, 4);
  // Throwing getter on `default`: error surfaces verbatim (not swallowed/wrapped).
  const g = { name: 'x', type: 'f32' };
  Object.defineProperty(g, 'default', { enumerable: true, get() { throw new Error('boom-getter'); } });
  assert.throws(
    () => normalizeTemplateDescriptor({
      templateId: 't.g', componentShapeKey: 's.g', skeletonElementCount: 0, slots: [], fields: [g],
    }),
    /boom-getter/,
  );
  // byteOffset/offset alias agreement + disagreement unchanged.
  assert.throws(
    () => normalizeTemplateDescriptor({
      templateId: 't.od', componentShapeKey: 's.od', skeletonElementCount: 0, slots: [],
      fields: [{ name: 'a', type: 'f32', default: 0, byteOffset: 4, offset: 8 }],
    }),
    /byteOffset and offset disagree/,
  );
  const alias = normalizeTemplateDescriptor({
    templateId: 't.ok', componentShapeKey: 's.ok', skeletonElementCount: 0, slots: [],
    fields: [{ name: 'a', type: 'f32', default: 0, offset: 8 }],
  });
  assert.equal(alias.fieldMap.get('a').offset, 8);
});

test('M321: box/color zero-copy aliasing preserved; defaults shared frozen constants', () => {
  const input = { templates: [{ name: 'e', nodes: [{ id: 'n', kind: 'rect', box: [1, 2, 3, 4], color: [0.1, 0.2, 0.3, 0.4] }] }] };
  const out = normalizeBundle(input);
  const n = out.templates.e.nodes[0];
  assert.equal(n.box, input.templates[0].nodes[0].box, 'box aliases caller array (zero-copy fast path)');
  assert.equal(n.color, input.templates[0].nodes[0].color, 'color aliases caller array (zero-copy fast path)');
  const bare = normalizeBundle({ templates: [{ name: 'e', nodes: [{ id: 'n', kind: 'rect', box: [0, 0, 1, 1] }] }] }).templates.e.nodes[0];
  assert.deepEqual([...bare.color], [0.2, 0.3, 0.5, 1]);
  assert.deepEqual([...bare.textColor], [1, 1, 1, 1]);
});

test('M321: auto field declared before same-type explicit field keeps base declaration-order layout', () => {
  const mk = (fields, templateId) => ({
    templateId, componentShapeKey: `s.${templateId}`, skeletonElementCount: 0, slots: [], fields,
  });

  // Plain shape from review P1-1: auto 'a' allocates from watermark 0; explicit
  // 'b'@16 only raises the f32 watermark when its declaration position is reached.
  const plain = normalizeTemplateDescriptor(mk([
    { name: 'a', type: 'f32', default: 0 },
    { name: 'b', type: 'f32', default: 0, byteOffset: 16 },
  ], 't.auto-first'));
  assert.equal(plain.fieldMap.get('a').offset, 0);
  assert.equal(plain.fieldMap.get('b').offset, 16);
  // Conventional f32 fields fill from watermark 20 (20/24/28/32) -> 36 bytes.
  assert.equal(plain.fieldMap.get('rect.x0').offset, 20);
  assert.equal(plain.fieldMap.get('rect.y1').offset, 32);
  assert.equal(plain.regions.f32.bytes, 36);
  assert.equal(plain.blockBytes, 44);

  // AIR1-adapter-shaped descriptor: content u32@0 explicit, width f32 auto,
  // progress f32@4 explicit. Width must sit at 0 (base) rather than 8.
  const air1 = normalizeTemplateDescriptor(mk([
    { name: 'content', type: 'u32', default: 0, byteOffset: 0 },
    { name: 'm27_width_0', type: 'f32', default: 0 },
    { name: 'm27_f32_4', type: 'f32', default: 4, byteOffset: 4 },
  ], 't.air1-shape'));
  assert.equal(air1.fieldMap.get('m27_width_0').offset, 0);
  assert.equal(air1.fieldMap.get('m27_f32_4').offset, 4);
  assert.equal(air1.fieldMap.get('content').offset, 0);
  // f32 region: width@0, m27_f32_4@4, conventional rect.x0..y1@8/12/16/20 -> 24 bytes.
  assert.equal(air1.regions.f32.bytes, 24);
  assert.equal(air1.regions.u32.base, 24);
  assert.equal(air1.fieldMap.get('content').blockOffset, 24);
  assert.equal(air1.blockBytes, 32);

  // A later-declared explicit field does not reserve its spot in the auto
  // watermark early: x@0, y@4, late@8 (base), not y@12.
  const hole = normalizeTemplateDescriptor(mk([
    { name: 'x', type: 'u32', default: 0 },
    { name: 'y', type: 'u32', default: 0 },
    { name: 'late', type: 'u32', default: 0, byteOffset: 8 },
  ], 't.hole'));
  assert.equal(hole.fieldMap.get('x').offset, 0);
  assert.equal(hole.fieldMap.get('y').offset, 4);
  assert.equal(hole.fieldMap.get('late').offset, 8);

  // An auto field still skips an explicit interval that actually overlaps it
  // even when that explicit field is declared later: x is pushed from 0 to 4.
  const pushed = normalizeTemplateDescriptor(mk([
    { name: 'x', type: 'f32', default: 0 },
    { name: 'late', type: 'f32', default: 0, byteOffset: 0 },
  ], 't.push'));
  assert.equal(pushed.fieldMap.get('late').offset, 0);
  assert.equal(pushed.fieldMap.get('x').offset, 4);
});

// Pre-M321 normalizeFields layout copy (base 5236e7d), test-local oracle for
// the randomized property test below. Kept verbatim in algorithm order.
const REF_CONVENTIONAL = [
  { name: 'rect.x0', type: 'f32', default: 0 },
  { name: 'rect.y0', type: 'f32', default: 0 },
  { name: 'rect.x1', type: 'f32', default: 0 },
  { name: 'rect.y1', type: 'f32', default: 0 },
  { name: 'content', type: 'u32', default: 0 },
  { name: 'visibleFlag', type: 'u16', default: 1 },
];
const refIsPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const refAlign4 = (v) => Math.ceil(v / 4) * 4;

function baseReferenceNormalizeFields(rawFields, templateId) {
  if (rawFields !== undefined && !Array.isArray(rawFields)) {
    throw new TypeError(`template '${templateId}': fields must be an array`);
  }
  const inputFields = rawFields === undefined ? [] : rawFields;
  const declared = new Map();
  for (let i = 0; i < inputFields.length; i += 1) {
    const raw = inputFields[i];
    if (!refIsPlainObject(raw)) throw new TypeError(`template '${templateId}' field[${i}]: expected object`);
    if (typeof raw.name !== 'string' || raw.name.length === 0) {
      throw new TypeError(`template '${templateId}' field[${i}]: name must be a non-empty string`);
    }
    if (declared.has(raw.name)) throw new Error(`template '${templateId}': duplicate field name '${raw.name}'`);
    if (!FIELD_TYPES.includes(raw.type)) {
      throw new Error(`template '${templateId}' field '${raw.name}': unsupported type '${String(raw.type)}'`);
    }
    if (!Object.prototype.hasOwnProperty.call(raw, 'default') || raw.default === undefined) {
      throw new TypeError(`template '${templateId}' field '${raw.name}': missing default value`);
    }
    const normalizedDefault = validateFieldValue(raw.type, raw.default, `template '${templateId}' field '${raw.name}' default`);
    let explicitOffset;
    const hasByteOffset = raw.byteOffset !== undefined;
    const hasOffset = raw.offset !== undefined;
    if (hasByteOffset || hasOffset) {
      if (hasByteOffset && hasOffset && raw.byteOffset !== raw.offset) {
        throw new RangeError(`template '${templateId}' field '${raw.name}': byteOffset and offset disagree`);
      }
      explicitOffset = hasByteOffset ? raw.byteOffset : raw.offset;
      if (!Number.isInteger(explicitOffset) || explicitOffset < 0) {
        throw new RangeError(`template '${templateId}' field '${raw.name}': byte offset must be a non-negative integer, got ${explicitOffset}`);
      }
      const align = FIELD_ALIGN[raw.type];
      if (explicitOffset % align !== 0) {
        throw new RangeError(`template '${templateId}' field '${raw.name}': byte offset ${explicitOffset} is not ${align}-byte aligned for ${raw.type}`);
      }
      if (explicitOffset + FIELD_SIZES[raw.type] > MAX_BLOCK_BYTES) {
        throw new RangeError(`template '${templateId}' field '${raw.name}': byte offset ${explicitOffset} exceeds max block bytes ${MAX_BLOCK_BYTES}`);
      }
    }
    declared.set(raw.name, { name: raw.name, type: raw.type, default: normalizedDefault, explicitOffset });
  }

  const ordered = [];
  for (const raw of inputFields) ordered.push(declared.get(raw.name));
  for (const conv of REF_CONVENTIONAL) {
    const existing = declared.get(conv.name);
    if (existing) {
      if (existing.type !== conv.type) {
        throw new TypeError(`template '${templateId}' field '${conv.name}': conventional field must have type '${conv.type}', got '${existing.type}'`);
      }
    } else {
      const injected = { name: conv.name, type: conv.type, default: conv.default, explicitOffset: undefined };
      declared.set(conv.name, injected);
      ordered.push(injected);
    }
  }

  const occupiedByType = {};
  const nextFreeByType = {};
  for (const t of FIELD_TYPES) { occupiedByType[t] = []; nextFreeByType[t] = 0; }
  for (const field of ordered) {
    if (field.explicitOffset === undefined) continue;
    const size = FIELD_SIZES[field.type];
    const list = occupiedByType[field.type];
    for (const interval of list) {
      if (field.explicitOffset < interval[1] && field.explicitOffset + size > interval[0]) {
        throw new RangeError(`template '${templateId}' field '${field.name}': explicit offset ${field.explicitOffset} overlaps another ${field.type} field`);
      }
    }
    list.push([field.explicitOffset, field.explicitOffset + size]);
  }
  for (const field of ordered) {
    const size = FIELD_SIZES[field.type];
    const align = FIELD_ALIGN[field.type];
    let offset;
    if (field.explicitOffset !== undefined) {
      offset = field.explicitOffset;
    } else {
      const list = occupiedByType[field.type];
      let candidate = Math.ceil(nextFreeByType[field.type] / align) * align;
      let moved = true;
      while (moved) {
        moved = false;
        for (const interval of list) {
          if (candidate < interval[1] && candidate + size > interval[0]) {
            candidate = Math.ceil(interval[1] / align) * align;
            moved = true;
            break;
          }
        }
      }
      offset = candidate;
      list.push([offset, offset + size]);
    }
    field.offset = offset;
    const end = offset + size;
    if (end > nextFreeByType[field.type]) nextFreeByType[field.type] = end;
    if (end > MAX_BLOCK_BYTES) {
      throw new RangeError(`template '${templateId}' field '${field.name}': layout exceeds max block bytes ${MAX_BLOCK_BYTES}`);
    }
  }

  const regions = {};
  let cursor = 0;
  for (const type of FIELD_TYPES) {
    const base = refAlign4(cursor);
    const bytes = nextFreeByType[type];
    const size = FIELD_SIZES[type];
    if (bytes % size !== 0) throw new RangeError(`template '${templateId}': ${type} region bytes ${bytes} not multiple of ${size}`);
    regions[type] = { base, bytes, count: bytes / size, size };
    cursor = base + bytes;
  }
  const blockBytes = refAlign4(cursor);
  if (blockBytes > MAX_BLOCK_BYTES) {
    throw new RangeError(`template '${templateId}': block size ${blockBytes} exceeds max block bytes ${MAX_BLOCK_BYTES}`);
  }

  const fields = [];
  const fieldMap = new Map();
  const fieldByRegionOffset = new Map();
  const fieldByBlockOffset = new Map();
  const defaults = {
    f32: new Float32Array(regions.f32.count),
    u32: new Uint32Array(regions.u32.count),
    i32: new Int32Array(regions.i32.count),
    u16: new Uint16Array(regions.u16.count),
    u8: new Uint8Array(regions.u8.count),
  };
  for (const raw of ordered) {
    const size = FIELD_SIZES[raw.type];
    const align = FIELD_ALIGN[raw.type];
    const regionBase = regions[raw.type].base;
    const field = Object.freeze({
      name: raw.name, type: raw.type, default: raw.default, size, align,
      offset: raw.offset, byteOffset: raw.offset, blockOffset: regionBase + raw.offset,
      index: raw.offset / size, region: raw.type, regionBase,
    });
    if (field.index !== Math.floor(field.index)) {
      throw new RangeError(`template '${templateId}' field '${field.name}': offset ${raw.offset} not aligned to element size ${size}`);
    }
    fields.push(field);
    fieldMap.set(field.name, field);
    fieldByRegionOffset.set(`${field.type}:${field.offset}`, field);
    fieldByBlockOffset.set(field.blockOffset, field);
    defaults[field.type][field.index] = field.default;
  }
  return { fields, fieldMap, fieldByRegionOffset, fieldByBlockOffset, regions, blockBytes, defaults };
}

function layoutSnapshot(normalized) {
  const regions = {};
  for (const t of FIELD_TYPES) regions[t] = { ...normalized.regions[t] };
  return {
    fields: normalized.fields.map((f) => ({
      name: f.name, type: f.type, default: f.default, size: f.size, align: f.align,
      offset: f.offset, byteOffset: f.byteOffset, blockOffset: f.blockOffset,
      index: f.index, region: f.region, regionBase: f.regionBase,
    })),
    regions,
    blockBytes: normalized.blockBytes,
    defaults: normalized.defaults === null || normalized.defaults === undefined
      ? null
      : Object.fromEntries(FIELD_TYPES.map((t) => [t, Array.from(normalized.defaults[t])])),
    fieldByRegionOffset: [...normalized.fieldByRegionOffset.entries()].map(([k, f]) => [k, f.name]),
    fieldByBlockOffset: [...normalized.fieldByBlockOffset.entries()].map(([k, f]) => [k, f.name]),
  };
}

function capture(fn) {
  try { return { ok: true, value: fn() }; }
  catch (err) { return { ok: false, error: { name: err.constructor.name, message: err.message } }; }
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('M321: 300 random field descriptors match pre-M321 layout reference (outputs + errors)', () => {
  const rnd = mulberry32(3212026);
  const int = (n) => Math.floor(rnd() * n);
  const types = ['f32', 'u32', 'i32', 'u16', 'u8'];
  let okCases = 0;
  let errorCases = 0;
  let autoBeforeExplicitCases = 0;

  for (let caseIdx = 0; caseIdx < 300; caseIdx += 1) {
    const count = 1 + int(8);
    const fields = [];
    const explicitByType = {};
    for (let j = 0; j < count; j += 1) {
      const type = types[int(types.length)];
      const f = { name: `f${j}`, type };
      if (type === 'f32') f.default = Math.round((rnd() * 20 - 10) * 100) / 100;
      else if (type === 'i32') f.default = int(201) - 100;
      else if (type === 'u32') f.default = int(1000);
      else if (type === 'u16') f.default = int(1000);
      else f.default = int(256);
      if (rnd() < 0.45) {
        const align = FIELD_ALIGN[type];
        let slot = int(12);
        // Reuse a previous explicit offset in the same type often enough to
        // exercise overlap errors; add a misaligned offset occasionally.
        const prior = explicitByType[type];
        if (prior && prior.length > 0 && rnd() < 0.2) slot = prior[int(prior.length)] / align;
        let offset = slot * align;
        if (align > 1 && rnd() < 0.05) offset += 1;
        f.byteOffset = offset;
        if (!prior) explicitByType[type] = [];
        explicitByType[type].push(offset);
      }
      fields.push(f);
    }
    const templateId = `t.rand${caseIdx}`;
    const desc = {
      templateId, componentShapeKey: `s.rand${caseIdx}`, skeletonElementCount: 0, slots: [], fields,
    };
    const ctx = `case ${caseIdx} fields=${JSON.stringify(fields)}`;

    const reference = capture(() => layoutSnapshot(baseReferenceNormalizeFields(fields, templateId)));
    const actual = capture(() => layoutSnapshot(normalizeTemplateDescriptor(desc)));
    assert.deepEqual(actual, reference, ctx);
    const layoutOnly = capture(() => layoutSnapshot(computeFieldLayout(fields, templateId)));
    const refLayoutOnly = reference.ok
      ? { ok: true, value: { ...reference.value, defaults: null } }
      : reference;
    assert.deepEqual(layoutOnly, refLayoutOnly, `computeFieldLayout ${ctx}`);

    if (actual.ok) {
      okCases += 1;
      const firstAuto = {};
      const lastExplicit = {};
      for (let idx = 0; idx < fields.length; idx += 1) {
        const f = fields[idx];
        if (f.byteOffset === undefined) {
          if (firstAuto[f.type] === undefined) firstAuto[f.type] = idx;
        } else {
          lastExplicit[f.type] = idx;
        }
      }
      for (const t of types) {
        if (firstAuto[t] !== undefined && lastExplicit[t] !== undefined && firstAuto[t] < lastExplicit[t]) {
          autoBeforeExplicitCases += 1;
          break;
        }
      }
    } else {
      errorCases += 1;
    }
  }
  assert.equal(okCases + errorCases, 300);
  assert.ok(errorCases >= 10, `expected overlap/alignment error coverage, got ${errorCases}/300`);
  assert.ok(autoBeforeExplicitCases >= 20, `expected auto-before-explicit coverage, got ${autoBeforeExplicitCases}`);
});

test('M321: falsy non-undefined text keeps base maxChars 1 (null/false/NaN/0/empty)', () => {
  const cases = [
    [null, 'null', 1],
    [false, 'false', 1],
    [NaN, 'NaN', 1],
    [0, '0', 1],
    ['', '', 1],
    [undefined, '', 1],
    ['abcd', 'abcd', 4],
    [12345, '12345', 5],
  ];
  for (const [text, expectedText, expectedMax] of cases) {
    const node = { id: 'n', kind: 'text', box: [0, 0, 10, 10], slot: { name: 't', type: 'text' } };
    if (text !== undefined) node.text = text;
    const out = normalizeBundle({ templates: [{ name: 'e', nodes: [node] }] }).templates.e;
    const n = out.nodes[0];
    assert.equal(n.text, expectedText, `node.text for ${String(text)}`);
    assert.equal(n.maxChars, expectedMax, `node.maxChars for ${String(text)}`);
    assert.equal(out.slots[0].maxChars, expectedMax, `slot.maxChars for ${String(text)}`);
  }
});

test('M321: scissorId error precedence matches pre-M321 object literal', () => {
  const run = (node) => capture(() => normalizeBundle({ templates: [{ name: 'e', nodes: [node] }] }));
  const base = { id: 'n', kind: 'rect', box: [0, 0, 1, 1] };

  // scissorId is validated before colors / progress / numbers, as in base.
  const scissorVsColor = run({ ...base, scissorId: -5, color: 'bad' });
  assert.equal(scissorVsColor.ok, false);
  assert.deepEqual(scissorVsColor.error, {
    name: 'RangeError',
    message: 'scissorId: expected non-negative integer, got -5',
  });
  const scissorVsProgress = run({ ...base, scissorId: -5, progress: 2 });
  assert.equal(scissorVsProgress.ok, false);
  assert.deepEqual(scissorVsProgress.error, {
    name: 'RangeError',
    message: 'scissorId: expected non-negative integer, got -5',
  });
  const scissorVsOpacity = run({ ...base, scissorId: -5, opacity: NaN });
  assert.equal(scissorVsOpacity.ok, false);
  assert.equal(scissorVsOpacity.error.message, 'scissorId: expected non-negative integer, got -5');

  // With a valid scissorId the color error surfaces unchanged.
  const colorOnly = run({ ...base, scissorId: 1, color: 'bad' });
  assert.equal(colorOnly.ok, false);
  assert.deepEqual(colorOnly.error, {
    name: 'TypeError',
    message: "node 'n' color: expected [r,g,b,a]",
  });

  // Progress range check runs after the literal (after textColor/prototypeTextBlock).
  const progressVsTextColor = run({ ...base, progress: 2, textColor: 'bad' });
  assert.equal(progressVsTextColor.ok, false);
  assert.deepEqual(progressVsTextColor.error, {
    name: 'TypeError',
    message: "node 'n' textColor: expected [r,g,b,a]",
  });
});

test('M321: normalizeNode reads each color-ish prop once and follows base getter order', () => {
  const reads = [];
  const values = {
    kind: 'rect',
    id: 'g',
    box: [0, 0, 10, 10],
    group: 'root',
    scissorId: 0,
    radii: 0,
    insets: 2,
    color: [1, 0, 0, 1],
    trackColor: [0, 0, 1, 1],
    fillColor: [0, 1, 0, 1],
    opacity: 0.5,
    visibleOpacity: 0.5,
    visible: true,
    progress: 0.5,
    text: 'hello',
    fontSize: 20,
    charAdvance: 5,
    align: 'left',
    maxChars: 5,
    textColor: [1, 1, 1, 1],
    prototypeTextBlock: false,
  };
  const node = {};
  for (const key of Object.keys(values)) {
    Object.defineProperty(node, key, {
      enumerable: true,
      get() { reads.push(key); return values[key]; },
    });
  }
  const out = normalizeBundle({ templates: [{ name: 'e', nodes: [node] }] }).templates.e.nodes[0];
  const order = [];
  for (const key of reads) if (order[order.length - 1] !== key) order.push(key);
  assert.deepEqual(order, [
    'kind', 'id', 'box', 'group', 'scissorId', 'radii', 'insets', 'color',
    'trackColor', 'fillColor', 'opacity', 'visibleOpacity', 'visible', 'progress',
    'text', 'fontSize', 'charAdvance', 'align', 'maxChars', 'textColor',
    'prototypeTextBlock',
  ]);
  const count = (key) => reads.filter((k) => k === key).length;
  for (const key of ['color', 'trackColor', 'fillColor', 'textColor', 'text']) {
    assert.equal(count(key), 1, `${key} getter fired ${count(key)} times`);
  }
  assert.equal(out.text, 'hello');
  assert.equal(out.maxChars, 5);
  assert.equal(out.align, 'left');
  assert.equal(out.group, 'root');
});
