import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  INSTANCE_FLAGS,
  packRenderPlan,
  renderPlanItemToInstanceFields,
  resolveTransformOriginPx,
} from '../../src/air-runtime/render-plan-pack.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const SRC_URL = new URL('../../src/air-runtime/render-plan-pack.mjs', import.meta.url);

function codedFault(message, code, causeMessage) {
  const err = new Error(message, { cause: new Error(causeMessage) });
  err.code = code;
  return err;
}

test('ADR-037 BASE_SHA pin, pure LF source, zero catch/try blocks and unchanged export surface', async () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  const source = readFileSync(SRC_URL, 'utf8');
  assert.equal(source.includes('\r'), false, 'source uses pure LF line endings');
  assert.equal(/\bfrom\s+['"]node:/.test(source), false, 'source has no node: imports');
  assert.equal(/\btry\s*\{/.test(source), false, 'source has no try blocks');
  assert.equal(/\bcatch\b/.test(source), false, 'source has no catch handlers');
  const mod = await import(SRC_URL.href);
  assert.deepEqual(Object.keys(mod).sort(), [
    'INSTANCE_FLAGS',
    'packRenderPlan',
    'renderPlanItemToInstanceFields',
    'resolveTransformOriginPx',
  ]);
  assert.equal(typeof mod.INSTANCE_FLAGS, 'object');
  assert.equal(mod.packRenderPlan.length, 1);
  assert.equal(mod.renderPlanItemToInstanceFields.length, 1);
  assert.equal(mod.resolveTransformOriginPx.length, 2);
});

test('mutation negative: textStroke width/color getter faults fail closed with cause and never read widthPx/strokeColor fallbacks', () => {
  const widthCause = new Error('host width storage corrupted');
  const widthFault = codedFault('textStroke.width getter failed', 'TEXT_STROKE_WIDTH_READ_FAILED', widthCause.message);
  let widthPxReads = 0;
  let addShapeCalls = 0;
  const stroke = {
    get width() {
      throw widthFault;
    },
    get widthPx() {
      widthPxReads += 1;
      return 4;
    },
    color: [0, 0, 1, 1],
  };
  assert.throws(
    () => packRenderPlan({ items: [{ kind: 5, rect: [0, 0, 20, 20], textStroke: stroke }] }, {
      clipTableBuilder: {
        addShape() { addShapeCalls += 1; return 0; },
        build() { return { shapeCount: addShapeCalls }; },
      },
    }),
    (err) => err === widthFault
      && err.code === 'TEXT_STROKE_WIDTH_READ_FAILED'
      && err.cause === widthFault.cause,
  );
  assert.equal(widthPxReads, 0, 'widthPx fallback must never run after width getter throws');

  const colorFault = codedFault('textStroke.color getter failed', 'TEXT_STROKE_COLOR_READ_FAILED', 'color storage fault');
  let strokeColorReads = 0;
  const colorStroke = {
    width: 2,
    get color() {
      throw colorFault;
    },
    get strokeColor() {
      strokeColorReads += 1;
      return [1, 0, 0, 1];
    },
  };
  assert.throws(
    () => packRenderPlan({ items: [{ kind: 5, rect: [0, 0, 20, 20], textStroke: colorStroke }] }),
    (err) => err === colorFault && err.code === 'TEXT_STROKE_COLOR_READ_FAILED' && err.cause === colorFault.cause,
  );
  assert.equal(strokeColorReads, 0, 'strokeColor fallback must never run after color getter throws');
});

test('mutation negative: transform origin getter fault propagates with cause and never packs default [0,0] origin fallback', () => {
  const originFault = codedFault('origin.x getter exploded', 'ORIGIN_AXIS_READ_FAILED', 'origin backing store fault');
  let originYReads = 0;
  const origin = {
    get x() {
      throw originFault;
    },
    get y() {
      originYReads += 1;
      return 12;
    },
  };
  const target = new Float32Array(INSTANCE_FLAGS.NONE + 44).fill(-99);
  assert.throws(
    () => packRenderPlan({ items: [{ kind: 1, rect: [0, 0, 100, 50], transformOrigin: origin }] }, { target }),
    (err) => err === originFault && err.code === 'ORIGIN_AXIS_READ_FAILED' && err.cause === originFault.cause,
  );
  assert.equal(originYReads, 0, 'origin.y fallback leg must not run after origin.x throws');
  assert.equal(target[10], -99, 'origin slot was never silently filled with default 0');
  assert.equal(target[11], -99, 'origin slot 2 was never silently filled with default 0');
});

test('mutation negative: clip record, clipBox rect and ancestry getter faults fail closed without legacy fallback', () => {
  const clipPickFault = codedFault('resolvedClipPath getter failed', 'CLIP_FIELD_READ_FAILED', 'clip field store fault');
  let clipSlotFallbackReads = 0;
  let addShapeCalls = 0;
  const builder = {
    addShape() {
      addShapeCalls += 1;
      return 0;
    },
    build() {
      return { shapeCount: 0 };
    },
  };
  const item = {
    rect: [0, 0, 10, 10],
    get resolvedClipPath() {
      throw clipPickFault;
    },
    get clipSlot() {
      clipSlotFallbackReads += 1;
      return 3;
    },
  };
  assert.throws(
    () => packRenderPlan({ items: [item] }, { clipTableBuilder: builder }),
    (err) => err === clipPickFault && err.code === 'CLIP_FIELD_READ_FAILED' && err.cause === clipPickFault.cause,
  );
  assert.equal(clipSlotFallbackReads, 0, 'clipSlot fallback is never consulted after resolvedClipPath getter throws');
  assert.equal(addShapeCalls, 0, 'clip builder never packs a partial batch after clip record read failure');

  const clipBoxFault = codedFault('clipBox getter failed', 'CLIP_RECT_READ_FAILED', 'clipBox backing fault');
  let rectFallbackReads = 0;
  const rectItem = {
    get clipBox() {
      throw clipBoxFault;
    },
    get rect() {
      rectFallbackReads += 1;
      return [0, 0, 50, 50];
    },
  };
  const carrierItem = {
    rect: [0, 0, 100, 100],
    resolvedClipPath: { type: 'circle', center: [5, 5], radius: 3 },
  };
  assert.throws(
    () => packRenderPlan({ items: [carrierItem, rectItem] }),
    (err) => err === clipBoxFault && err.code === 'CLIP_RECT_READ_FAILED' && err.cause === clipBoxFault.cause,
  );
  assert.equal(rectFallbackReads, 0, 'rect fallback must not be read when clipBox getter throws');

  const ancestryFault = codedFault('nodeClipShapes getter failed', 'CLIP_ANCESTRY_READ_FAILED', 'ancestry store fault');
  let legacyClipBoxReads = 0;
  const plan = {
    get nodeClipShapes() {
      throw ancestryFault;
    },
    items: [
      { rect: [0, 0, 40, 40], resolvedClipPath: { type: 'circle', center: [5, 5], radius: 3 } },
      {
        rect: [1, 1, 10, 10],
        get clipBox() {
          legacyClipBoxReads += 1;
          return [0, 0, 40, 40];
        },
      },
    ],
  };
  assert.throws(
    () => packRenderPlan(plan),
    (err) => err === ancestryFault && err.code === 'CLIP_ANCESTRY_READ_FAILED' && err.cause === ancestryFault.cause,
  );
  assert.equal(legacyClipBoxReads, 0, 'legacy bbox containment fallback must never run when ancestry read throws');
});

test('packing kernel and custom writer faults propagate with cause and never return a partial packed result', () => {
  const polygon = { type: 'polygon', fillRule: 'nonzero', points: [[0, 0], [10, 0], [10, 10]] };
  const kernelFault = codedFault('clip kernel addShape trap', 'CLIP_KERNEL_ADD_SHAPE_FAILED', 'native clip table full');
  let buildCalls = 0;
  assert.throws(
    () => packRenderPlan({ items: [{ kind: 1, rect: [0, 0, 10, 10], resolvedClipPath: polygon }] }, {
      clipTableBuilder: {
        addShape() {
          throw kernelFault;
        },
        build() {
          buildCalls += 1;
          return { shapeCount: 0 };
        },
      },
    }),
    (err) => err === kernelFault && err.code === 'CLIP_KERNEL_ADD_SHAPE_FAILED' && err.cause === kernelFault.cause,
  );
  assert.equal(buildCalls, 0, 'clip table build fallback never runs after addShape failure');

  const writerFault = codedFault('custom writer failure', 'INSTANCE_WRITER_FAILED', 'buffer write fault');
  let secondItemFieldsCalls = 0;
  const items = [
    { kind: 1, rect: [1, 2, 3, 4] },
    { kind: 1, get rect() { secondItemFieldsCalls += 1; return [5, 6, 7, 8]; } },
  ];
  assert.throws(
    () => packRenderPlan({ items }, {
      writeInstance() {
        throw writerFault;
      },
    }),
    (err) => err === writerFault && err.code === 'INSTANCE_WRITER_FAILED' && err.cause === writerFault.cause,
  );
  assert.equal(secondItemFieldsCalls, 0, 'no later items are packed after writer failure');

  assert.equal(typeof renderPlanItemToInstanceFields({ kind: 1 }).aPosSize, 'object');
  assert.deepEqual(resolveTransformOriginPx('center', [0, 0, 100, 50]), [50, 25]);
});

test('in-memory source mutation guard rejects reintroduced swallow catches', () => {
  const source = readFileSync(SRC_URL, 'utf8');
  const anchor = 'function packClipItemRect(item) {';
  assert.ok(source.includes(anchor), 'anchor exists in fail-closed source');
  const mutated = source.replace(
    anchor,
    `${anchor}\n  try { return null; } catch (_e) { return null; }`,
  );
  assert.notEqual(mutated, source);
  assert.equal(/\bcatch\b/.test(mutated), true, 'guard detects reintroduced swallow catch');
  assert.equal(/\bcatch\b/.test(source), false, 'delivered source remains free of catch handlers');
});
