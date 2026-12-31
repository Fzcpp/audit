// M550: clip-path kernel-first routing and empirical parity.
//
// Exercises src/air-assembly/clip-path.mjs against the real committed abi-v8
// clip kernel in crates/audit-core/dist-v5/audit_core.wasm (CAP_RENDER_GEOM_CLIP):
//   1. >= 100 kernel-covered shape cases across inset (+ round), circle,
//      ellipse, polygon (many points / percentages / mixed units), rect, xywh
//      and border-box / padding-box / content-box / fill-box / stroke-box
//      keywords: every kernel-bound result is compared against the bare-JS
//      oracle geometry (bounding box, full shape fields and polygon vertex
//      coordinates within f32 tolerance), with kernel build/session spies
//      proving the kernel actually executed each resolution.
//   2. Reference-box keyword consistency: padding-box / content-box insets
//      from ctx.referenceInsets, box-carried borderWidths/paddingWidths and
//      StyleRecord v2 words produce identical geometry and clipBox/refBoxUsed
//      on JS and kernel paths; fill-box / stroke-box fail closed to null
//      consistently unless an explicit ctx.referenceBox override is given.
//   3. Kernel-first contract: valid kernel shapes are returned verbatim (never
//      recomputed through JS), kernel-covered shapes never fall back to JS on
//      null misses from kernelFirst adapters, and JS runs only for genuinely
//      kernel-uncovered grammar (non-affine min()/max()/clamp() calc and
//      ellipse corner-keyword radii) or explicit unsupported-input signals.
//   4. Fail-closed typed errors: throwing stub kernel adapters, throwing
//      kernel wasm exports (air_render_build / air_render_set_clip_refbox),
//      non-zero protocol build statuses and malformed kernel shapes all throw
//      ClipPathKernelError (code CLIP_PATH_KERNEL_ERROR) from
//      resolveClipPathForBox, resolveClipPathString and attachResolvedClipPath
//      — never swallowed into JS geometry, null, or unclipped extras.
//   5. Unconfigured bare unit-test behavior: with clearClipPathKernel() the
//      pure JS oracle resolves shapes without touching wasm and never throws.

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  attachResolvedClipPath,
  clearClipPathKernel,
  clipShapeBounds,
  clipShapeContainsPoint,
  configureClipPathKernel,
  createClipPathKernelAdapter,
  getClipPathKernel,
  parseBasicClipPath,
  resolveClipPathForBox,
  resolveClipPathString,
} from '../../src/air-assembly/clip-path.mjs';

const CORE_V5_PATH = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);

let cachedCore = null;
function loadCoreV5() {
  if (cachedCore === null) {
    const bytes = readFileSync(CORE_V5_PATH);
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
    cachedCore = instance.exports;
  }
  return cachedCore;
}

afterEach(() => {
  clearClipPathKernel();
});

const EPS = 1e-3;

const BOX = Object.freeze({ x: 10, y: 20, w: 120, h: 80 });
const ALT_BOX = Object.freeze({ x: -15, y: 40, w: 200, h: 60 });
const INSETS = Object.freeze({
  border: Object.freeze({ top: 4, right: 6, bottom: 5, left: 7 }),
  padding: Object.freeze({ top: 3, right: 2, bottom: 4, left: 1 }),
});
const BASE_CTX = Object.freeze({
  fontSize: 12,
  rootFontSize: 16,
  viewport: Object.freeze({ width: 800, height: 600 }),
  referenceInsets: INSETS,
});

function closeTo(actual, expected, label, eps = EPS) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${String(actual)}`);
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${String(actual)}`);
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: ${actual} != ${expected} (|diff|=${Math.abs(actual - expected)}, eps=${eps})`,
  );
}

function expectedBoundsOf(shape) {
  if (shape.type === 'inset') {
    return { x: shape.rect.x, y: shape.rect.y, w: shape.rect.w, h: shape.rect.h };
  }
  if (shape.type === 'polygon') {
    const xs = shape.points.map((p) => p.x);
    const ys = shape.points.map((p) => p.y);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    return { x: minX, y: minY, w: Math.max(...xs) - minX, h: Math.max(...ys) - minY };
  }
  if (shape.type === 'circle') {
    return {
      x: shape.center.x - shape.radius,
      y: shape.center.y - shape.radius,
      w: 2 * shape.radius,
      h: 2 * shape.radius,
    };
  }
  return {
    x: shape.center.x - shape.radiusX,
    y: shape.center.y - shape.radiusY,
    w: 2 * shape.radiusX,
    h: 2 * shape.radiusY,
  };
}

function assertRectClose(actual, expected, label, eps = EPS) {
  assert.ok(actual && expected, `${label}: rect must exist`);
  for (const key of ['x', 'y', 'w', 'h']) {
    closeTo(actual[key], expected[key], `${label}.${key}`, eps);
  }
}

function assertShapeClose(actual, expected, label, eps = EPS) {
  assert.ok(actual && typeof actual === 'object', `${label}: kernel shape must exist`);
  assert.ok(expected && typeof expected === 'object', `${label}: oracle shape must exist`);
  assert.equal(actual.type, expected.type, `${label}: shape type`);

  if (expected.type === 'polygon') {
    assert.equal(actual.fillRule, expected.fillRule, `${label}: fillRule`);
    assert.equal(actual.points.length, expected.points.length, `${label}: polygon vertex count`);
    for (let i = 0; i < expected.points.length; i += 1) {
      closeTo(actual.points[i].x, expected.points[i].x, `${label}.points[${i}].x`, eps);
      closeTo(actual.points[i].y, expected.points[i].y, `${label}.points[${i}].y`, eps);
    }
  } else if (expected.type === 'inset') {
    assertRectClose(actual.rect, expected.rect, `${label}.rect`, eps);
    if (expected.round === null) {
      assert.equal(actual.round, null, `${label}: round must be null`);
    } else {
      assert.ok(actual.round, `${label}: round must be present`);
      for (let i = 0; i < 4; i += 1) {
        closeTo(actual.round.horizontal[i], expected.round.horizontal[i], `${label}.round.h[${i}]`, eps);
      }
      if (expected.round.vertical === null) {
        assert.equal(actual.round.vertical, null, `${label}: round.vertical must be null`);
      } else {
        assert.ok(actual.round.vertical, `${label}: round.vertical must be present`);
        for (let i = 0; i < 4; i += 1) {
          closeTo(actual.round.vertical[i], expected.round.vertical[i], `${label}.round.v[${i}]`, eps);
        }
      }
    }
  } else if (expected.type === 'circle') {
    closeTo(actual.center.x, expected.center.x, `${label}.center.x`, eps);
    closeTo(actual.center.y, expected.center.y, `${label}.center.y`, eps);
    closeTo(actual.radius, expected.radius, `${label}.radius`, eps);
  } else if (expected.type === 'ellipse') {
    closeTo(actual.center.x, expected.center.x, `${label}.center.x`, eps);
    closeTo(actual.center.y, expected.center.y, `${label}.center.y`, eps);
    closeTo(actual.radiusX, expected.radiusX, `${label}.radiusX`, eps);
    closeTo(actual.radiusY, expected.radiusY, `${label}.radiusY`, eps);
  }

  // Bounding-box parity (computed directly from the shape geometry).
  assertRectClose(expectedBoundsOf(actual), expectedBoundsOf(expected), `${label}.bounds`, eps);
  if (expected.type === 'inset' && expected.rect.w > 0 && expected.rect.h > 0
    && expected.rect.x >= 0 && expected.rect.y >= 0) {
    // Interior sample points agree under point-in-shape containment.
    const cx = expected.rect.x + expected.rect.w / 2;
    const cy = expected.rect.y + expected.rect.h / 2;
    assert.equal(
      clipShapeContainsPoint(actual, cx, cy),
      clipShapeContainsPoint(expected, cx, cy),
      `${label}: containment at rect center`,
    );
  }
  // clipShapeBounds helper agrees with direct bounds on non-degenerate shapes.
  const helperBounds = clipShapeBounds(actual);
  if (helperBounds !== null) {
    assertRectClose(helperBounds, expectedBoundsOf(actual), `${label}.clipShapeBounds`, eps);
  }
}

// Wrap dist-v5 exports with counting spies on the build session functions the
// clip kernel adapter drives. Uses a plain wrapper object (wasm export tables
// have non-configurable properties, so Proxy traps on them are unsafe).
function createSpyKernelSource() {
  const real = loadCoreV5();
  const counts = {
    build: 0,
    setClipRefbox: 0,
    setSideTables: 0,
    sessionNew: 0,
    sessionFree: 0,
  };
  const exportsObj = { memory: real.memory };
  for (const key of Object.keys(real)) {
    if (key === 'memory') continue;
    exportsObj[key] = (...args) => real[key](...args);
  }
  exportsObj.air_render_build = (handle) => {
    counts.build += 1;
    return real.air_render_build(handle);
  };
  exportsObj.air_render_set_clip_refbox = (handle, ptr, rows) => {
    counts.setClipRefbox += 1;
    return real.air_render_set_clip_refbox(handle, ptr, rows);
  };
  exportsObj.air_render_set_side_tables = (handle, ptr, words) => {
    counts.setSideTables += 1;
    return real.air_render_set_side_tables(handle, ptr, words);
  };
  exportsObj.air_render_session_new = () => {
    counts.sessionNew += 1;
    return real.air_render_session_new();
  };
  exportsObj.air_render_session_free = (handle) => {
    counts.sessionFree += 1;
    return real.air_render_session_free(handle);
  };
  return { exportsObj, memory: real.memory, counts };
}

function isKernelFault(error) {
  return error instanceof Error
    && error.name === 'ClipPathKernelError'
    && error.code === 'CLIP_PATH_KERNEL_ERROR';
}

// ---------------------------------------------------------------------------
// Case catalog
// ---------------------------------------------------------------------------

function buildParityCases() {
  const cases = [];
  const add = (label, decl, ctx = BASE_CTX, box = BOX, extra = {}) => {
    cases.push({ label, decl, ctx, box, ...extra });
  };

  // 1. inset + round (px / % / mixed units / calc / single vs slash radii).
  const insetForms = [
    'inset(0)',
    'inset(10px)',
    'inset(10%)',
    'inset(5px 10px)',
    'inset(5% 10% 15% 20%)',
    'inset(10px 15% 8px 20px)',
    'inset(-5px 10px -8px 12px)',
    'inset(2em 1rem 3vh 2vw)',
    'inset(2ch 4ch 1ch 3ch)',
    'inset(calc(10% + 4px) calc(20% - 5px) calc(5% + 2px) calc(15% - 3px))',
    'inset(0 round 8px)',
    'inset(0 round 10px 20px)',
    'inset(0 round 5px 10px 15px 20px)',
    'inset(5px round 12px / 6px)',
    'inset(5px 10px round 10px 20px 30px 40px / 5px 10px 15px 20px)',
    'inset(0 round 10%)',
    'inset(0 round 10% / 20%)',
    'inset(0 round 10% 20% 30% 40%)',
    'inset(0 round calc(10% + 2px))',
    'inset(0 round calc(5% + 3px) / calc(8% + 1px))',
    'inset(0 round 80px 90px)',
  ];
  for (const form of insetForms) add(`inset ${form}`, form);
  add('inset negative-extent offsets', 'inset(60% 10% 10% 10%)');
  add('inset negative-extent horizontal', 'inset(10% 65% 10% 65%)');
  add('inset on alt box round', 'inset(8px 12px 6px 4px round 7px 9px)', BASE_CTX, ALT_BOX);

  // 2. circle (radii, keywords, positions, edge offsets).
  const circleForms = [
    'circle()',
    'circle(25px)',
    'circle(30%)',
    'circle(3em)',
    'circle(2rem)',
    'circle(5vw)',
    'circle(6vh)',
    'circle(4ch)',
    'circle(closest-side)',
    'circle(farthest-side)',
    'circle(closest-corner)',
    'circle(farthest-corner)',
    'circle(closest-side at 40px 30px)',
    'circle(closest-side at left top)',
    'circle(closest-side at right bottom)',
    'circle(farthest-side at left bottom)',
    'circle(closest-corner at 20px 60px)',
    'circle(farthest-corner at 20px 60px)',
    'circle(closest-side at 200px 40px)',
    'circle(20px at 30% 70%)',
    'circle(20px at right 10px bottom 20%)',
    'circle(20px at left 15% top 25%)',
    'circle(18px at top)',
    'circle(22px at bottom 12px right 8px)',
    'circle(calc(15% + 5px) at calc(50% - 4px) 40%)',
    'circle(calc(10% - 20px) at center)',
    'circle(0px at 30px 20px)',
  ];
  for (const form of circleForms) add(`circle ${form}`, form);
  add('circle on alt box', 'circle(closest-side at 60px 20px)', BASE_CTX, ALT_BOX);

  // 3. ellipse (lengths, percentages, side keywords; corner keywords are
  // proven kernel-uncovered and tested in their own group below).
  const ellipseForms = [
    'ellipse()',
    'ellipse(30px 20px)',
    'ellipse(25% 15%)',
    'ellipse(25% 20px)',
    'ellipse(30px 40%)',
    'ellipse(closest-side closest-side)',
    'ellipse(closest-side farthest-side)',
    'ellipse(farthest-side closest-side)',
    'ellipse(farthest-side farthest-side)',
    'ellipse(20px 10px at 30% 60%)',
    'ellipse(20% 25% at right 10px bottom 5px)',
    'ellipse(closest-side 12px at left 20px center)',
    'ellipse(3em 1.5em at 40% 50%)',
    'ellipse(20% 10% at top)',
    'ellipse(20px calc(30% - 4px) at center)',
    'ellipse(closest-side calc(10% - 20%) at left top)',
    'ellipse(0px 20px at 30% 40%)',
  ];
  for (const form of ellipseForms) add(`ellipse ${form}`, form);
  add('ellipse corner keywords (JS-uncovered grammar)', 'ellipse(closest-corner farthest-corner at 50% 50%)', BASE_CTX, BOX, { expectKernelBuild: false });
  add('ellipse mixed corner keyword (JS-uncovered grammar)', 'ellipse(40px closest-corner at 20% 80%)', BASE_CTX, BOX, { expectKernelBuild: false });

  // 4. polygon (triangles, quads, many-point convex/star/self-intersecting,
  // percentages, px, mixed units, fill rules).
  add('polygon triangle pct', 'polygon(0% 0%, 100% 0%, 50% 100%)');
  add('polygon triangle px', 'polygon(10px 10px, 90px 15px, 40px 65px)');
  add('polygon evenodd bowtie', 'polygon(evenodd, 0% 0%, 100% 100%, 100% 0%, 0% 100%)');
  add('polygon nonzero bowtie', 'polygon(nonzero, 0% 0%, 100% 100%, 100% 0%, 0% 100%)');
  add('polygon mixed units', 'polygon(2em 1rem, 50% 10vh, calc(100% - 12px) 60%, 10vw 2ch)');
  add('polygon calc cut boxhead style', 'polygon(0 0, calc(100% - 14px) 0, 100% 14px, 100% 100%, 0 100%)');
  for (const count of [3, 4, 5, 7, 8, 12, 16, 24, 32, 48, 64, 96, 128]) {
    const pts = [];
    for (let i = 0; i < count; i += 1) {
      const angle = (2 * Math.PI * i) / count;
      const radius = i % 2 === 0 ? 46 : 24;
      const x = (50 + radius * Math.cos(angle)).toFixed(3);
      const y = (50 + radius * Math.sin(angle)).toFixed(3);
      pts.push(`${x}% ${y}%`);
    }
    add(`polygon ${count}-point star pct`, `polygon(${pts.join(', ')})`);
    add(`polygon ${count}-point evenodd star pct`, `polygon(evenodd, ${pts.join(', ')})`);
  }

  // 5. rect() and xywh().
  const rectForms = [
    'rect(0 100% 100% 0)',
    'rect(10px 100px 60px 20px)',
    'rect(10% 80% 80% 10%)',
    'rect(auto 80% auto 20px)',
    'rect(auto auto auto auto)',
    'rect(5px 110px 70px 15px round 8px)',
    'rect(5px 110px 70px 15px round 5px 10px / 8px 12px)',
    'rect(50px 20px 20px 80px)',
    'rect(20% 30% 40% 70%)',
    'rect(calc(5% + 2px) 90% calc(100% - 5px) 10px round 6px)',
  ];
  for (const form of rectForms) add(`rect ${form}`, form);

  const xywhForms = [
    'xywh(0 0 100% 100%)',
    'xywh(10px 5px 60px 40px)',
    'xywh(10% 20% 50% 40%)',
    'xywh(-5px -5px 50% 50%)',
    'xywh(2em 1rem 20vw 10vh round 5px)',
    'xywh(5px 10px 80px 40px round 6px 10px / 8px 12px)',
    'xywh(10% 10% 40% 30% round 15%)',
    'xywh(0 0 0 20px)',
    'xywh(10% 10% 120% 20%)',
  ];
  for (const form of xywhForms) add(`xywh ${form}`, form);

  // 6. Geometry-box keywords across every family.
  for (const kw of ['border-box', 'padding-box', 'content-box']) {
    add(`${kw} inset round`, `${kw} inset(10% round 10px)`);
    add(`${kw} circle pct`, `${kw} circle(25% at 40% 60%)`);
    add(`${kw} ellipse`, `${kw} ellipse(30% 20% at center)`);
    add(`${kw} polygon`, `${kw} polygon(0 0, 100% 0, 50% 100%)`);
    add(`${kw} rect`, `${kw} rect(5% 95% 90% 5% round 4px)`);
    add(`${kw} xywh`, `${kw} xywh(10% 10% 60% 50%)`);
  }
  for (const kw of ['fill-box', 'stroke-box']) {
    add(`${kw} inset without referenceBox (fail-closed null)`, `${kw} inset(10%)`, BASE_CTX, BOX, { expectNull: true });
    add(`${kw} circle without referenceBox (fail-closed null)`, `${kw} circle(30%)`, BASE_CTX, BOX, { expectNull: true });
    const explicitRef = { referenceBox: { x: 30, y: 40, w: 80, h: 40 } };
    const refCtx = { ...BASE_CTX, ...explicitRef };
    add(`${kw} inset with explicit referenceBox`, `${kw} inset(10%)`, refCtx);
    add(`${kw} circle with explicit referenceBox`, `${kw} circle(30%)`, refCtx);
    add(`${kw} polygon with explicit referenceBox`, `${kw} polygon(0 0, 100% 0, 50% 100%)`, refCtx);
  }
  for (const kw of ['padding-box', 'content-box']) {
    add(`${kw} without insets fails closed null`, `${kw} inset(0)`, {
      fontSize: 12, rootFontSize: 16, viewport: { width: 800, height: 600 },
    }, BOX, { expectNull: true });
  }

  return cases;
}

// ---------------------------------------------------------------------------
// 1. Empirical parity: >= 100 shape cases on real dist-v5 with kernel spy
// ---------------------------------------------------------------------------

test('M550 catalog covers every required shape family with >= 100 kernel-covered cases', () => {
  const cases = buildParityCases();
  const kernelCovered = cases.filter((c) => c.expectKernelBuild !== false);
  assert.ok(cases.length >= 150, `expected >=150 total cases, got ${cases.length}`);
  assert.ok(kernelCovered.length >= 100, `expected >=100 kernel-covered cases, got ${kernelCovered.length}`);
  const text = cases.map((c) => c.decl).join('\n');
  for (const needle of ['round', 'circle(', 'ellipse(', 'polygon(', 'rect(', 'xywh(',
    'border-box', 'padding-box', 'content-box', 'fill-box', 'stroke-box']) {
    assert.ok(text.includes(needle), `catalog must include ${needle}`);
  }
  const pointsCount = cases.find((c) => c.label === 'polygon 128-point star pct');
  assert.ok(pointsCount, 'catalog includes high-vertex-count polygons');
});

test('M550 kernel-first parity: kernel-covered shapes match JS bounds, points and vertices, and call the kernel', () => {
  const allCases = buildParityCases();
  const covered = allCases.filter((c) => c.expectKernelBuild !== false);
  assert.ok(covered.length >= 100, `need >=100 kernel-covered cases, have ${covered.length}`);

  const { exportsObj, memory, counts } = createSpyKernelSource();
  let adapterCalls = 0;
  const realAdapter = createClipPathKernelAdapter({ exports: exportsObj, memory });
  assert.equal(realAdapter.kernelFirst, true);
  configureClipPathKernel({
    kernelFirst: true,
    resolveClipPath(clipPath, box, ctx) {
      adapterCalls += 1;
      return realAdapter.resolveClipPath(clipPath, box, ctx);
    },
  });
  assert.equal(getClipPathKernel() !== null, true);

  for (const testCase of covered) {
    const { label, decl, ctx, box, expectNull } = testCase;
    const record = parseBasicClipPath(decl, ctx);
    assert.ok(record, `${label}: parseBasicClipPath must parse '${decl}'`);

    clearClipPathKernel();
    const jsProbe = { ...ctx };
    const jsShape = resolveClipPathForBox(record, box, jsProbe);

    configureClipPathKernel({
      kernelFirst: true,
      resolveClipPath(clipPath, targetBox, resolveCtx) {
        adapterCalls += 1;
        return realAdapter.resolveClipPath(clipPath, targetBox, resolveCtx);
      },
    });
    const buildsBefore = counts.build;
    const refboxBefore = counts.setClipRefbox;
    const adapterCallsBefore = adapterCalls;
    const kernelProbe = { ...ctx };
    const kernelShape = resolveClipPathForBox(record, box, kernelProbe);

    assert.equal(adapterCalls, adapterCallsBefore + 1, `${label}: configured adapter must be called (not pure JS)`);
    if (!expectNull) {
      assert.ok(counts.build > buildsBefore, `${label}: kernel air_render_build must run`);
      assert.ok(counts.setClipRefbox > refboxBefore, `${label}: kernel refbox row must be staged`);
    }

    if (expectNull || jsShape === null) {
      assert.equal(kernelShape, null, `${label}: kernel and JS both fail closed to null`);
    } else {
      assertShapeClose(kernelShape, jsShape, label);
    }

    // refBoxUsed reported by the kernel path matches the JS reference box,
    // and attachResolvedClipPath reports the same reference box as clipBox.
    if (kernelShape !== null) {
      assert.ok(kernelProbe.refBoxUsed, `${label}: kernel path must report ctx.refBoxUsed`);
      assert.ok(jsProbe.refBoxUsed, `${label}: JS path must report ctx.refBoxUsed`);
      assert.deepEqual(kernelProbe.refBoxUsed, jsProbe.refBoxUsed, `${label}: refBoxUsed deep-equal parity`);

      const extras = { clipPath: record };
      const attached = attachResolvedClipPath(extras, box, { ...ctx });
      assert.ok(attached !== extras, `${label}: attachResolvedClipPath returns a copy with geometry`);
      assert.equal(attached.clipPath, record, `${label}: symbolic clipPath preserved verbatim`);
      assertShapeClose(attached.resolvedClipPath, jsShape, `${label} attachResolvedClipPath`);
      assertRectClose(attached.clipBox, kernelProbe.refBoxUsed, `${label}.clipBox`, 1e-3);
    }

    // String entry point routes through the same kernel path.
    const buildsBeforeStr = counts.build;
    const viaString = resolveClipPathString(decl, box, { ...ctx });
    if (kernelShape === null) assert.equal(viaString, null, `${label}: string form null parity`);
    else assertShapeClose(viaString, kernelShape, `${label} resolveClipPathString`);
    if (kernelShape !== null) assert.ok(counts.build > buildsBeforeStr, `${label}: string entry calls kernel`);
  }

  assert.ok(adapterCalls >= covered.length, `adapter invoked for every case (${adapterCalls}/${covered.length})`);
  clearClipPathKernel();
  assert.equal(getClipPathKernel(), null);
});

test('M550 geometry-box refBox resolution is consistent across insets sources and entry points', () => {
  const v2Words = new Uint32Array(128);
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  const setV2f = (idx, px) => { f32[0] = px; v2Words[idx] = 1; v2Words[idx + 1] = u32[0]; };
  setV2f(27, INSETS.padding.top);
  setV2f(29, INSETS.padding.right);
  setV2f(31, INSETS.padding.bottom);
  setV2f(33, INSETS.padding.left);
  setV2f(35, INSETS.border.top);
  setV2f(37, INSETS.border.right);
  setV2f(39, INSETS.border.bottom);
  setV2f(41, INSETS.border.left);

  const boxVariants = [
    { label: 'ctx.referenceInsets', box: BOX, ctxExtra: { referenceInsets: INSETS } },
    { label: 'box borderWidths/paddingWidths', box: { ...BOX, borderWidths: [4, 6, 5, 7], paddingWidths: [3, 2, 4, 1] }, ctxExtra: {} },
    { label: 'box StyleRecord v2 words', box: { ...BOX, styleRecordV2: v2Words }, ctxExtra: {} },
    { label: 'box borderTopWidth.. + paddingTop..', box: {
      ...BOX,
      borderTopWidth: 4, borderRightWidth: 6, borderBottomWidth: 5, borderLeftWidth: 7,
      paddingTop: 3, paddingRight: 2, paddingBottom: 4, paddingLeft: 1,
    }, ctxExtra: {} },
  ];

  for (const variant of boxVariants) {
    for (const kw of ['border-box', 'padding-box', 'content-box']) {
      for (const shape of ['inset(10%)', 'circle(30% at 25% 75%)', 'polygon(0 0, 100% 0, 0 100%)']) {
        const label = `${variant.label} ${kw} ${shape}`;
        const decl = `${kw} ${shape}`;
        const ctx = { ...BASE_CTX, ...variant.ctxExtra };
        const record = parseBasicClipPath(decl, ctx);
        assert.equal(record.refBox, kw);

        clearClipPathKernel();
        const jsProbe = {};
        const jsShape = resolveClipPathForBox(record, variant.box, Object.assign(jsProbe, ctx));
        assert.ok(jsShape, `${label}: JS oracle resolves`);

        const { exportsObj, memory, counts } = createSpyKernelSource();
        configureClipPathKernel({ exports: exportsObj, memory });
        const kProbe = {};
        const kernelShape = resolveClipPathForBox(record, variant.box, Object.assign(kProbe, ctx));
        assert.ok(counts.build > 0, `${label}: kernel called`);
        assertShapeClose(kernelShape, jsShape, label);
        assertRectClose(kProbe.refBoxUsed, jsProbe.refBoxUsed, `${label} refBoxUsed`);

        const attached = attachResolvedClipPath({ clipPath: record }, variant.box, ctx);
        assertRectClose(attached.clipBox, jsProbe.refBoxUsed, `${label} clipBox`);
        assertShapeClose(attached.resolvedClipPath, jsShape, `${label} attached`);
        clearClipPathKernel();
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Kernel-first: no JS fallback on kernel success or covered misses
// ---------------------------------------------------------------------------

test('M550 kernel-first: prebuilt adapter valid shape is returned verbatim without JS recomputation', () => {
  const box = { x: 10, y: 20, w: 120, h: 80 };
  const distinctive = {
    type: 'inset',
    rect: { x: 123, y: 234, w: 17, h: 19 },
    round: { horizontal: [1, 2, 3, 4], vertical: [5, 6, 7, 8] },
  };
  let calls = 0;
  configureClipPathKernel({
    resolveClipPath(clipPath, targetBox) {
      calls += 1;
      assert.equal(targetBox.w, 120, 'adapter receives normalized border box');
      assert.ok(clipPath && typeof clipPath === 'object');
      return distinctive;
    },
  });

  const record = parseBasicClipPath('polygon(0 0, 100% 0, 0 100%)');
  const viaBox = resolveClipPathForBox(record, box, {});
  assert.equal(calls, 1);
  assertShapeClose(viaBox, distinctive, 'prebuilt adapter polygon bypasses JS');

  const extras = { clipPath: record, keep: 'me' };
  const attached = attachResolvedClipPath(extras, box, {});
  assert.equal(attached.keep, 'me');
  assertShapeClose(attached.resolvedClipPath, distinctive, 'attachResolvedClipPath uses kernel geometry');
  assert.equal(calls, 2);

  const viaString = resolveClipPathString('circle(20px at 10px 20px)', box, {});
  assertShapeClose(viaString, distinctive, 'resolveClipPathString uses kernel geometry');
  assert.equal(calls, 3);
});

test('M550 kernel-first: kernelFirst adapter clean null on kernel-covered shapes never runs JS oracle', () => {
  let calls = 0;
  configureClipPathKernel({
    kernelFirst: true,
    resolveClipPath() {
      calls += 1;
      return null;
    },
  });
  const box = { x: 10, y: 20, w: 120, h: 80 };
  for (const decl of ['inset(10px)', 'circle(20%)', 'polygon(0 0, 50% 100%, 100% 0)', 'rect(5px 90px 40px 10px)', 'xywh(5px 5px 20px 20px)', 'padding-box inset(0)']) {
    const record = parseBasicClipPath(decl);
    assert.equal(resolveClipPathForBox(record, box, { referenceInsets: INSETS }), null, `${decl}: null stays null`);
  }
  assert.equal(calls, 6, 'kernel consulted on every covered shape');

  // Non-kernelFirst custom adapter without a result on an uncovered grammar
  // shape still resolves via the JS oracle.
  calls = 0;
  configureClipPathKernel({
    resolveClipPath() { calls += 1; return null; },
  });
  const uncovered = parseBasicClipPath('ellipse(closest-corner farthest-corner)');
  const resolved = resolveClipPathForBox(uncovered, box, {});
  assert.ok(resolved && resolved.type === 'ellipse');
  assert.equal(calls, 1);
});

test('M550 uncovered grammar routes to JS oracle and never calls wasm build', () => {
  const { exportsObj, memory, counts } = createSpyKernelSource();
  configureClipPathKernel({ exports: exportsObj, memory });
  const box = { x: 10, y: 20, w: 120, h: 80 };
  const uncoveredDecls = [
    'inset(min(10%, 20px))',
    'inset(max(10%, 20px))',
    'inset(clamp(5px, 10%, 30px))',
    'circle(min(20%, 30px) at 50% 50%)',
    'polygon(0 0, min(50%, 40px) 10%, 100% 100%)',
    'ellipse(closest-corner farthest-corner at 50% 50%)',
    'ellipse(farthest-corner closest-side at 30% 40%)',
  ];
  for (const decl of uncoveredDecls) {
    clearClipPathKernel();
    const js = resolveClipPathString(decl, box, { ...BASE_CTX });
    assert.ok(js, `${decl}: JS oracle resolves`);
    configureClipPathKernel({ exports: exportsObj, memory });
    const before = counts.build;
    const viaKernelBound = resolveClipPathString(decl, box, { ...BASE_CTX });
    assert.equal(counts.build, before, `${decl}: uncovered grammar must not run wasm build`);
    assertShapeClose(viaKernelBound, js, decl);
    clearClipPathKernel();
  }

  // Explicit CLIP_PATH_UNSUPPORTED_INPUT signal from a custom adapter also
  // delegates that record to the JS oracle, while plain errors never do.
  let calls = 0;
  const unsupported = new Error('custom adapter cannot encode this record');
  unsupported.code = 'CLIP_PATH_UNSUPPORTED_INPUT';
  configureClipPathKernel({
    resolveClipPath() { calls += 1; throw unsupported; },
  });
  const shape = resolveClipPathForBox(parseBasicClipPath('inset(10px)'), box, {});
  assert.equal(calls, 1);
  assertShapeClose(shape, { type: 'inset', rect: { x: 20, y: 30, w: 100, h: 60 }, round: null }, 'explicit unsupported signal');
});

// ---------------------------------------------------------------------------
// 3. Fail-closed typed errors — never swallowed to JS
// ---------------------------------------------------------------------------

test('M550 fail-closed: stub kernel adapter throwing never falls back to JS geometry', () => {
  const box = { x: 10, y: 20, w: 120, h: 80 };
  clearClipPathKernel();
  const record = parseBasicClipPath('inset(10px)');
  const jsShape = resolveClipPathForBox(record, box, {});
  assert.ok(jsShape && jsShape.type === 'inset', 'JS oracle resolves this shape when unbound');

  const boom = new Error('stub kernel export exploded');
  let calls = 0;
  configureClipPathKernel({
    kernelFirst: true,
    resolveClipPath() {
      calls += 1;
      throw boom;
    },
  });

  assert.throws(() => resolveClipPathForBox(record, box, {}), (err) => {
    assert.ok(isKernelFault(err), `expected typed ClipPathKernelError, got ${err}`);
    assert.equal(err.cause, boom, 'original throw preserved as cause');
    return true;
  });
  assert.equal(calls, 1);

  // attachResolvedClipPath must propagate the fault instead of returning extras unchanged.
  const extras = { clipPath: record };
  assert.throws(() => attachResolvedClipPath(extras, box, {}), isKernelFault);
  // resolveClipPathString must propagate the fault instead of returning null.
  assert.throws(() => resolveClipPathString('inset(10px)', box, {}), isKernelFault);
  // Inherit chains whose parent resolution hits the kernel also propagate faults.
  assert.throws(
    () => resolveClipPathForBox({ type: 'inherit' }, box, { parentClipPath: parseBasicClipPath('circle(20px)') }),
    isKernelFault,
  );
  assert.equal(extras.resolvedClipPath, undefined);
});

test('M550 fail-closed: real wasm build export throwing or failing with protocol status throws typed error', () => {
  const box = { x: 10, y: 20, w: 120, h: 80 };
  const record = parseBasicClipPath('inset(10px 20px 30px 40px)');
  clearClipPathKernel();
  const jsShape = resolveClipPathForBox(record, box, {});
  assert.ok(jsShape && jsShape.rect.w === 60, 'JS would happily resolve this shape');

  const scenarios = [
    {
      label: 'air_render_build throws',
      mutate(exportsObj) {
        const realBuild = exportsObj.air_render_build;
        exportsObj.air_render_build = () => {
          void realBuild;
          throw new Error('wasm trap: unreachable');
        };
      },
    },
    {
      label: 'air_render_set_clip_refbox throws',
      mutate(exportsObj) {
        exportsObj.air_render_set_clip_refbox = () => { throw new Error('refbox staging trap'); };
      },
    },
    {
      label: 'air_render_build returns protocol status 2',
      mutate(exportsObj) {
        exportsObj.air_render_build = () => 2;
      },
    },
    {
      label: 'air_render_build returns unsupported-feature status 3',
      mutate(exportsObj) {
        exportsObj.air_render_build = () => 3;
      },
    },
  ];

  for (const scenario of scenarios) {
    const { exportsObj, memory } = createSpyKernelSource();
    scenario.mutate(exportsObj);
    configureClipPathKernel({ exports: exportsObj, memory });
    assert.throws(() => resolveClipPathForBox(record, box, {}), isKernelFault, scenario.label);
    assert.throws(() => resolveClipPathString('inset(10px 20px 30px 40px)', box, {}), isKernelFault, `${scenario.label} (string)`);
    assert.throws(() => attachResolvedClipPath({ clipPath: record }, box, {}), isKernelFault, `${scenario.label} (attach)`);
    clearClipPathKernel();
  }
});

test('M550 fail-closed: malformed non-null kernel shapes throw typed error instead of falling back', () => {
  const box = { x: 10, y: 20, w: 120, h: 80 };
  const record = parseBasicClipPath('circle(20px)');
  const badReturns = [
    { type: 'circle', center: { x: 0, y: 0 }, radius: -5 },
    { type: 'circle', center: { x: Number.NaN, y: 0 }, radius: 10 },
    { type: 'polygon', fillRule: 'nonzero', points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] },
    { type: 'unknown-shape' },
    'inset(10px)',
    42,
  ];
  for (const bad of badReturns) {
    configureClipPathKernel({
      kernelFirst: true,
      resolveClipPath() { return bad; },
    });
    assert.throws(() => resolveClipPathForBox(record, box, {}), isKernelFault, `bad return ${JSON.stringify(bad)}`);
  }
});

// ---------------------------------------------------------------------------
// 4. Unconfigured bare unit-test JS oracle behavior
// ---------------------------------------------------------------------------

test('M550 unconfigured (no kernel configured) JS oracle works and never throws', () => {
  clearClipPathKernel();
  assert.equal(getClipPathKernel(), null);
  const box = { x: 10, y: 20, w: 120, h: 80 };
  const ctx = { ...BASE_CTX };

  assertShapeClose(
    resolveClipPathString('inset(10px 20px round 5px)', box, ctx),
    { type: 'inset', rect: { x: 30, y: 30, w: 80, h: 60 }, round: { horizontal: [5, 5, 5, 5], vertical: null } },
    'unconfigured inset round',
  );
  const circle = resolveClipPathString('circle(50% at 50% 50%)', box, ctx);
  assert.equal(circle.type, 'circle');
  assert.deepEqual(circle.center, { x: 70, y: 60 });

  // Fail-closed null cases return null and never throw.
  for (const decl of ['none', 'url(#clip)', 'path("M0 0 L10 0 L0 10 Z")', 'not-a-shape(', 'circle(closest-side at 500px 500px)']) {
    assert.doesNotThrow(() => resolveClipPathString(decl, box, ctx), `bare resolveClipPathString('${decl}')`);
    assert.equal(resolveClipPathString(decl, box, ctx), null);
  }
  assert.equal(resolveClipPathForBox(parseBasicClipPath('inset(0)'), null, ctx), null);
  assert.equal(resolveClipPathForBox(null, box, ctx), null);
  assert.equal(clipShapeBounds(null), null);
  assert.equal(clipShapeContainsPoint(null, 0, 0), false);

  const extras = { clipPath: parseBasicClipPath('polygon(0 0, 100% 0, 50% 100%)'), other: 7 };
  const attached = attachResolvedClipPath(extras, box, ctx);
  assert.ok(attached.resolvedClipPath && attached.resolvedClipPath.type === 'polygon');
  assert.equal(attached.clipPath, extras.clipPath);
  assert.equal(attached.other, 7);
});
