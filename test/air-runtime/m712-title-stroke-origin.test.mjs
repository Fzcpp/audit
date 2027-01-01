import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Batch parity is covered by the air-render m712 suite (createInstanceFields
// resolves the same token to [12.5, 52]); here we pin the live air-runtime
// origin helpers, pack path, and live kernel plan item emission.
import {
  RENDER_KIND,
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  normalizeBoxExtras,
  normalizeStyle,
  normalizeTransformOriginRecord,
} from '../../src/air-runtime/render-plan-style.mjs';
import {
  packRenderPlan,
  renderPlanItemToInstanceFields,
  resolveTransformOriginPx,
} from '../../src/air-runtime/render-plan-pack.mjs';
import { createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { encodeStyleRecordV2, STYLE_V2_ENUM } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import { encodeUst1, decodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';

const M712_CORE = loadCoreWasm({
  wasmBytes: new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
  abi: 5,
});

function f32BitsOf(v) {
  return new Uint32Array(new Float32Array([v]).buffer)[0] >>> 0;
}

// UST1 transform-row length units: 0 unset / 1 px / 2 percent; units 3..9
// (em/rem/vw/vh/...) resolve to 0 px in the kernel. Center/edge keywords are
// staged as their equivalent percentages so the kernel resolves them against
// the item box.
function originAxisLength(token, axis) {
  if (typeof token === 'number') return Number.isFinite(token) ? { unit: 1, value: Math.fround(token) } : { unit: 1, value: 0 };
  if (typeof token !== 'string') return { unit: 1, value: 0 };
  const t = token.trim().toLowerCase();
  if (t === 'center') return { unit: 2, value: 50 };
  if (axis === 'x') {
    if (t === 'left') return { unit: 2, value: 0 };
    if (t === 'right') return { unit: 2, value: 100 };
  } else {
    if (t === 'top') return { unit: 2, value: 0 };
    if (t === 'bottom') return { unit: 2, value: 100 };
  }
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)?$/.exec(t);
  if (!m) return { unit: 1, value: 0 };
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return { unit: 1, value: 0 };
  return (!m[2] || m[2] === 'px') ? { unit: 1, value: Math.fround(v) } : { unit: 2, value: Math.fround(v) };
}

function buildKernelPlan(input) {
  const adapter = createRenderPlanCoreAdapter({ exports: M712_CORE.exports, memory: M712_CORE.memory });
  try {
    const st = createSideTables();
    const styleOfRaw = typeof input.styleOf === 'function' ? input.styleOf : () => null;
    const extrasOfRaw = typeof input.boxExtrasOf === 'function' ? input.boxExtrasOf : null;
    const cache = new Map();

    const infoFor = (rawStyle, extras) => {
      const s = (rawStyle && typeof rawStyle === 'object') ? rawStyle : {};
      const ex = (extras && typeof extras === 'object') ? extras : {};
      const fields = { display: 'block' };
      if (typeof s.opacity === 'number') fields.opacity = s.opacity;
      const row = encodeStyleRecordV2(fields);
      row[1] = STYLE_V2_ENUM.display[s.display] ?? 2;
      const bg = Array.isArray(s.bgColor) ? s.bgColor : [0, 0, 0, 0];
      for (let i = 0; i < 4; i += 1) row[89 + i] = f32BitsOf(bg[i] || 0);
      const originToken = s.transformOrigin !== undefined && s.transformOrigin !== null ? s.transformOrigin : ex.transformOrigin;
      const normOrigin = normalizeTransformOriginRecord(originToken ?? null);
      const transform = Array.isArray(s.transform) ? s.transform.slice() : [1, 0, 0, 1, 0, 0];
      if (s.transform || normOrigin) {
        st.transforms.push({
          matrix: transform.map((v) => Math.fround(Number(v) || 0)),
          originX: normOrigin ? originAxisLength(normOrigin.x, 'x') : { unit: 0, value: 0 },
          originY: normOrigin ? originAxisLength(normOrigin.y, 'y') : { unit: 0, value: 0 },
          originZ: { unit: 0, value: 0 },
          translatePercentX: 0,
          translatePercentY: 0,
          translatePercentCrossX: 0,
          translatePercentCrossY: 0,
          perspective: { unit: 0, value: 0 },
        });
        row[110] = st.transforms.length;
      }
      return { row, origin: normOrigin ? { ...normOrigin } : null };
    };

    const nodeInfo = (node) => {
      if (!cache.has(node)) cache.set(node, infoFor(styleOfRaw(node), extrasOfRaw ? extrasOfRaw(node) : null));
      return cache.get(node);
    };
    const pseudoList = Array.isArray(input.pseudoElements)
      ? input.pseudoElements.map((p) => {
          const info = infoFor(p.style, p.boxExtras);
          return { ...p, styleRecordV2: info.row, __origin: info.origin };
        })
      : null;

    const preWalk = (n) => {
      if (!n || typeof n !== 'object') return;
      nodeInfo(n);
      for (const child of (Array.isArray(n.childNodes) ? n.childNodes : [])) preWalk(child);
    };
    preWalk(input.root);

    const ust1Bytes = encodeUst1({ tables: st, strings: [], styleCount: 0 }, { canonical: false });
    const tablesV2 = decodeUst1(ust1Bytes);

    const res = adapter.buildPlan({
      ...input,
      viewport: { dpr: 1, ...(input.viewport || {}) },
      styleRecordV2Of: (node, pseudo) => {
        if (pseudo && pseudoList) {
          const found = pseudoList.find((p) => p.originNode === node && p.pseudo === pseudo);
          if (found) return found.styleRecordV2;
        }
        return nodeInfo(node).row;
      },
      styleRecordV2SideTables: tablesV2,
      ...(pseudoList ? { pseudoElements: pseudoList } : {}),
    });

    return res.plan;
  } finally {
    adapter.dispose();
  }
}

// M712 round-2 (review rev-m712-r2 P2): the resolver's CSS-default center
// transform-origin token must reach the shader on the LIVE render-plan paint
// path. `.title-slash` bakes `skewX(-18deg) translateY(.05em)` into the item
// matrix and declares no transform-origin longhand, so Chrome pivots the skew
// about the box center (50% 50%); the plan path used to drop the token in
// `normalizeBoxExtras` and hard-write `aMatLoc2.zw = [0, 0]`, pivoting about
// the top-left (~13px left). These tests pin the full
// resolver-token -> extras -> style row -> staged UST1 transform row ->
// kernel item/matrix/origin -> packed-instance chain.
const TAN = Math.tan((-18 * Math.PI) / 180);
const SKEW_MATRIX = [1, 0, TAN, 1, 0, 5]; // skewX(-18deg) + translateY(5px at 100px font)
const CENTER_ORIGIN = { x: '50%', y: '50%', z: null };

function attrOffset(name) {
  const attrib = INSTANCE_ATTRIBS.find((a) => a.name === name);
  assert.ok(attrib, `missing attrib ${name}`);
  return attrib.offsetFloats;
}

function slotOf(buffer, index, name) {
  const base = index * INSTANCE_STRIDE_FLOATS + attrOffset(name);
  return Array.from(buffer.slice(base, base + 4));
}

function closeArray(actual, expected, eps = 1e-6) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps, `index ${i}: expected ${actual[i]} ~= ${expected[i]}`);
  }
}

// Shader CPU replica (shaders.mjs vertex): screen = pos + origin + M*(local - origin) + t.
function applyVertex(rect, matrix, originPx, localX, localY) {
  const relX = localX - originPx[0];
  const relY = localY - originPx[1];
  return [
    rect[0] + originPx[0] + matrix[0] * relX + matrix[2] * relY + matrix[4],
    rect[1] + originPx[1] + matrix[1] * relX + matrix[3] * relY + matrix[5],
  ];
}

function buildSlashPlan(extrasOrigin) {
  const slash = { nodeId: 2, tagName: 'SPAN', childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [slash] };
  const plan = buildKernelPlan({
    root,
    styleOf: (node) => (node === slash
      ? { bgColor: [1, 1, 1, 1], transform: SKEW_MATRIX.slice() }
      : { bgColor: [0, 0, 0, 0] }),
    layoutOf: (node) => (node === slash
      ? { x: 375.2, y: 10, width: 25, height: 104 }
      : { x: 0, y: 0, width: 100, height: 80 }),
    boxExtrasOf: (node) => (node === slash
      ? { transformOrigin: JSON.parse(JSON.stringify(extrasOrigin)) }
      : null),
    viewport: { width: 1000, height: 800 },
  });
  return { plan, slash };
}

test('M712: normalizeBoxExtras keeps the structured transformOrigin token (clone, bogus -> null)', () => {
  const raw = { transformOrigin: { x: '50%', y: '50%', z: null } };
  const normalized = normalizeBoxExtras(raw);
  assert.deepEqual(normalized.transformOrigin, CENTER_ORIGIN);
  assert.notEqual(normalized.transformOrigin, raw.transformOrigin, 'token is cloned, not aliased');

  const mutated = normalized.transformOrigin;
  mutated.x = 'left';
  assert.equal(raw.transformOrigin.x, '50%', 'mutating the normalized token must not touch the source record');

  assert.equal(normalizeBoxExtras({}).transformOrigin, null);
  assert.equal(normalizeBoxExtras({ transformOrigin: null }).transformOrigin, null);
  assert.equal(normalizeBoxExtras({ transformOrigin: { x: {}, y: 2 } }).transformOrigin, null);
  assert.equal(normalizeBoxExtras({ transformOrigin: 'center' }).transformOrigin.x, 'center');
  assert.equal(normalizeBoxExtras({ transformOrigin: 42 }).transformOrigin, null);
  assert.equal(normalizeBoxExtras({ transformOrigin: { x: 'left', y: 'top', z: 7 } }).transformOrigin, null);
  // Pixel and array forms survive untouched; a missing axis centers (CSS default counterpart).
  assert.deepEqual(normalizeBoxExtras({ transformOrigin: { x: 12.5, y: 52 } }).transformOrigin, { x: 12.5, y: 52 });
  assert.deepEqual(normalizeBoxExtras({ transformOrigin: [7, 8] }).transformOrigin, { x: 7, y: 8 });
  assert.deepEqual(normalizeBoxExtras({ transformOrigin: { x: 'left' } }).transformOrigin, { x: 'left', y: '50%' });
});

test('M712: normalizeStyle merges the extras origin with explicit-style precedence', () => {
  const fromExtras = normalizeStyle({ bgColor: [1, 0, 0, 1] }, null, { transformOrigin: CENTER_ORIGIN });
  assert.deepEqual(fromExtras.transformOrigin, CENTER_ORIGIN);

  const explicitWins = normalizeStyle(
    { bgColor: [1, 0, 0, 1], transformOrigin: { x: '0%', y: '0%', z: null } },
    null,
    { transformOrigin: CENTER_ORIGIN },
  );
  assert.deepEqual(explicitWins.transformOrigin, { x: '0%', y: '0%', z: null });

  const kebabWins = normalizeStyle(
    { bgColor: [1, 0, 0, 1], 'transform-origin': 'left top' },
    null,
    { transformOrigin: CENTER_ORIGIN },
  );
  // Bare CSS shorthand is kept verbatim (keyword axes resolve at pack time); it must beat the extras token.
  assert.deepEqual(kebabWins.transformOrigin, { x: 'left', y: 'top' });
  assert.deepEqual(resolveTransformOriginPx(kebabWins.transformOrigin, [0, 0, 40, 20]), [0, 0]);

  assert.equal(normalizeStyle({ bgColor: [1, 0, 0, 1] }, null, null).transformOrigin, null);
  assert.equal(normalizeStyle({ bgColor: [1, 0, 0, 1] }, null, {}).transformOrigin, null);
});

test('M712: resolveTransformOriginPx mirrors batch originTokenPx across producer forms', () => {
  const rect = [375.2, 10, 25, 104];
  assert.deepEqual(resolveTransformOriginPx(CENTER_ORIGIN, rect), [12.5, 52]);
  assert.deepEqual(resolveTransformOriginPx({ x: '0%', y: '0%', z: null }, rect), [0, 0]);
  assert.deepEqual(resolveTransformOriginPx({ x: 'right', y: 'bottom' }, rect), [25, 104]);
  assert.deepEqual(resolveTransformOriginPx({ x: '10px', y: '20%' }, rect), [10, 20.8]);
  assert.deepEqual(resolveTransformOriginPx({ x: 3, y: 4 }, rect), [3, 4]);
  assert.deepEqual(resolveTransformOriginPx([7, 8], rect), [7, 8]);
  assert.deepEqual(resolveTransformOriginPx({ x: 'potato', y: 'top' }, rect), [0, 0]);
  assert.deepEqual(resolveTransformOriginPx(null, rect), [0, 0]);
  assert.deepEqual(normalizeTransformOriginRecord({ x: 'left', y: 'top', junk: 1 }), { x: 'left', y: 'top' });
});

test('M712: kernel plan carries the center origin onto the slash item and packs aMatLoc2.zw non-zero', () => {
  const { plan } = buildSlashPlan(CENTER_ORIGIN);
  assert.equal(plan.items.length, 1);
  const item = plan.items[0];
  assert.equal(item.kind, RENDER_KIND.BOX);
  closeArray(item.rect, [375.2, 10, 25, 104], 1e-4);
  closeArray(item.matrix, SKEW_MATRIX, 1e-6);
  closeArray(item.originPx, [12.5, 52], 1e-9);

  const fields = renderPlanItemToInstanceFields(item);
  closeArray(fields.aMatLoc1, [1, 0, TAN, 1], 1e-6);
  closeArray(fields.aMatLoc2, [0, 5, 12.5, 52], 1e-9);

  const packed = packRenderPlan(plan);
  closeArray(slotOf(packed.buffer, 0, 'aMatLoc1'), [1, 0, TAN, 1], 1e-6);
  closeArray(slotOf(packed.buffer, 0, 'aMatLoc2'), [0, 5, 12.5, 52], 1e-9);
});

test('M712: center-pivot shader math keeps the slash center fixed (top-left pivot shifts ~13px left)', () => {
  const { plan } = buildSlashPlan(CENTER_ORIGIN);
  const item = plan.items[0];
  const fields = renderPlanItemToInstanceFields(item);
  const originPx = [fields.aMatLoc2[2], fields.aMatLoc2[3]];

  // The box center is the pivot: it maps to itself (+ the translateY baked into the matrix).
  const center = applyVertex(item.rect, item.matrix, originPx, 12.5, 52);
  closeArray(center, [Math.fround(375.2) + 12.5, 10 + 52 + 5], 1e-9);

  // Top-left pivot (legacy [0, 0] slots): the same center lands ~13.5px left —
  // the exact defect this fix removes (tan(18deg) * 52 ≈ 16.9 - ... on the slash height).
  const legacy = applyVertex(item.rect, item.matrix, [0, 0], 12.5, 52);
  const shift = center[0] - legacy[0];
  const expectedShift = Math.abs(Math.fround(TAN)) * 52;
  assert.ok(Math.abs(shift - expectedShift) < 1e-6, `expected center-vs-legacy shift ~${expectedShift}, got ${shift}`);
  assert.ok(shift > 13, 'the legacy top-left pivot must be materially (~13px) left of the center pivot');

  // The resolved pivot equals the resolver-level center of the 25x104 box
  // (the air-render batch suite pins createInstanceFields to the same [12.5, 52]).
  closeArray(originPx, [12.5, 52], 1e-9);
});

test('M712: explicit left-top origin packs aMatLoc2.zw = [0, 0] while the center default packs non-zero', () => {
  const explicit = buildSlashPlan({ x: '0%', y: '0%', z: null }).plan.items[0];
  assert.equal(Object.prototype.hasOwnProperty.call(explicit, 'originPx'), false, 'zero origin is omitted by the kernel');
  closeArray(renderPlanItemToInstanceFields(explicit).aMatLoc2, [0, 5, 0, 0], 1e-9);

  const centered = buildSlashPlan(CENTER_ORIGIN).plan.items[0];
  closeArray(centered.originPx, [12.5, 52], 1e-9);
  closeArray(renderPlanItemToInstanceFields(centered).aMatLoc2, [0, 5, 12.5, 52], 1e-9);
});

test('M712: absent origin keeps items token-free and packed slots byte-identical to legacy', () => {
  const { plan } = buildSlashPlan(null);
  const item = plan.items[0];
  assert.equal(Object.prototype.hasOwnProperty.call(item, 'transformOrigin'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(item, 'originPx'), false);
  closeArray(renderPlanItemToInstanceFields(item).aMatLoc2, [0, 5, 0, 0], 1e-9);

  // Hand-built legacy item (no origin field at all): historical behavior preserved exactly.
  const legacy = renderPlanItemToInstanceFields({
    kind: RENDER_KIND.BOX,
    rect: [375.2, 10, 25, 104],
    matrix: SKEW_MATRIX.slice(),
    color: [1, 1, 1, 1],
  });
  closeArray(legacy.aMatLoc2, [0, 5, 0, 0], 1e-9);

  // Explicit pixel slots on a hand-built item still win over the token (documented precedence).
  const explicitPx = renderPlanItemToInstanceFields({
    kind: RENDER_KIND.BOX,
    rect: [375.2, 10, 25, 104],
    matrix: SKEW_MATRIX.slice(),
    transformOrigin: CENTER_ORIGIN,
    originX: 1,
    originY: 2,
  });
  closeArray(explicitPx.aMatLoc2, [0, 5, 1, 2], 1e-9);
});

test('M712: glyph items never carry the element origin (sub-rect pivot would be wrong)', () => {
  const textNode = { nodeType: 3, nodeId: 10, textContent: '/' };
  const slash = { nodeId: 2, tagName: 'SPAN', childNodes: [textNode] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [slash] };
  const plan = buildKernelPlan({
    root,
    styleOf: (node) => (node === slash
      ? { bgColor: [1, 1, 1, 1], color: [1, 1, 1, 1], transform: SKEW_MATRIX.slice() }
      : { bgColor: [0, 0, 0, 0] }),
    layoutOf: (node) => (node === slash
      ? { x: 375.2, y: 10, width: 25, height: 104 }
      : (node === textNode
        ? { x: 375.2, y: 10, width: 25, height: 104 }
        : { x: 0, y: 0, width: 100, height: 80 })),
    boxExtrasOf: (node) => (node === slash ? { transformOrigin: CENTER_ORIGIN } : null),
    textRunsProvider: (node) => (node === textNode
      ? { runs: [{ text: '/', rect: [375.2, 10, 25, 104], glyphs: [{ rect: [375.2, 10, 25, 104], uvs: [0, 0, 1, 1], textureRef: 0 }] }] }
      : null),
    viewport: { width: 1000, height: 800 },
  });
  const glyph = plan.items.find((i) => i.kind === RENDER_KIND.GLYPH);
  assert.ok(glyph, 'expected one glyph item');
  assert.equal(Object.prototype.hasOwnProperty.call(glyph, 'transformOrigin'), false);
  closeArray(renderPlanItemToInstanceFields(glyph).aMatLoc2, [0, 0, 0, 0], 1e-9);
});

test('M712: pseudo-element paint carries the resolved kernel origin too (staged transform row shared path)', () => {
  const host = { nodeId: 2, tagName: 'DIV', childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [host] };
  const plan = buildKernelPlan({
    root,
    styleOf: (node) => (node === host
      ? { bgColor: [0, 0, 0, 0] }
      : { bgColor: [0, 0, 0, 0] }),
    layoutOf: (node) => (node === host
      ? { x: 50, y: 60, width: 40, height: 20 }
      : { x: 0, y: 0, width: 100, height: 80 }),
    pseudoElements: [{
      originNode: host,
      pseudo: '::before',
      style: { bgColor: [1, 0, 0, 1], transform: [2, 0, 0, 2, 0, 0] },
      layoutBox: { x: 50, y: 60, w: 40, h: 20 },
      boxExtras: { transformOrigin: CENTER_ORIGIN },
    }],
    viewport: { width: 1000, height: 800 },
  });
  const pseudoItems = plan.items.filter((i) => i.pseudo === '::before');
  assert.ok(pseudoItems.length >= 1, 'expected the pseudo background item');
  for (const item of pseudoItems) {
    closeArray(item.originPx, [20, 10], 1e-9);
    closeArray(renderPlanItemToInstanceFields(item).aMatLoc2.slice(2), [20, 10], 1e-9);
  }
});

test('M712: live origin/pack source stays LF-clean and free of node: imports, and src barrel exports origin helpers', () => {
  const styleSource = readFileSync(new URL('../../src/air-runtime/render-plan-style.mjs', import.meta.url), 'utf8');
  const packSource = readFileSync(new URL('../../src/air-runtime/render-plan-pack.mjs', import.meta.url), 'utf8');
  assert.equal(styleSource.includes('\r\n'), false, 'render-plan-style.mjs must stay LF');
  assert.equal(packSource.includes('\r\n'), false, 'render-plan-pack.mjs must stay LF');
  assert.equal(/from\s+['"]node:/.test(styleSource), false, 'render-plan-style.mjs must not import node: builtins');
  assert.equal(/from\s+['"]node:/.test(packSource), false, 'render-plan-pack.mjs must not import node: builtins');
  assert.ok(styleSource.includes('export function normalizeTransformOriginRecord'), 'origin normalizer lives in render-plan-style.mjs');
  // M777: the pack path now resolves the origin into locals (`originX`/`originY`) and
  // emits `aMatLoc2: [m4, m5, originX, originY]`; pin the live literal and keep the
  // retired `matrix[4]/matrix[5]/originPx[0]/originPx[1]` form (plus swapped/interleaved
  // origin permutations) rejected so the assertion keeps its teeth.
  assert.ok(packSource.includes('aMatLoc1: [m0, m1, m2, m3],'), 'pack path emits matrix rows m0..m3 in aMatLoc1');
  assert.ok(packSource.includes('aMatLoc2: [m4, m5, originX, originY],'), 'pack path emits resolved origin slots (M777)');
  assert.ok(packSource.includes('const resolved = resolveTransformOriginPx(item.transformOrigin, values);'), 'pack path resolves the carried transform-origin token against the item rect');
  assert.equal(packSource.includes('aMatLoc2: [matrix[4], matrix[5], originPx[0], originPx[1]]'), false, 'retired pre-M777 pack literal must stay absent');
  assert.equal(packSource.includes('aMatLoc2: [m4, originX, m5, originY],'), false, 'origin slots must not interleave with the matrix m4/m5 slots');
  assert.equal(packSource.includes('aMatLoc2: [originX, originY, m4, m5],'), false, 'origin slots must stay in aMatLoc2.zw, not the xy lanes');
  assert.equal(packSource.includes('aMatLoc2: [m4, m5, originY, originX],'), false, 'origin slots must not swap X/Y');
  assert.equal(typeof normalizeTransformOriginRecord, 'function');
  assert.equal(typeof resolveTransformOriginPx, 'function');
  assert.equal(typeof packRenderPlan, 'function');
});
