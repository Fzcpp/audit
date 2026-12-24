import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadFontShaper } from '../../src/font-shaper-rs/index.mjs';
import { createRuntime, updateTextSlot } from '../../src/runtime/slots-update.mjs';
import { createTemplateRegistry as createSharedTemplateRegistry } from '../../src/runtime/templates.mjs';
import { createMetrics, FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';
import { createTextAdvanceProvider } from '../../src/text-l1/pen-run.mjs';
import { buildMinimalTtf } from '../font-shaper-rs/fixture.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const SLOTS_UPDATE_PATH = path.join(AUDIT_DIR, 'src', 'runtime', 'slots-update.mjs');
const FONT_SHAPER_WASM_PATH = path.join(AUDIT_DIR, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');

function findArialPath() {
  const candidates = [
    'C:/Windows/Fonts/arial.ttf',
    '/Library/Fonts/Arial.ttf',
    '/System/Library/Fonts/Supplemental/Arial.ttf',
    '/usr/share/fonts/truetype/msttcorefonts/Arial.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

function hudTemplate(overrides = {}) {
  return {
    templateId: overrides.templateId || 'l1.real-hud',
    componentShapeKey: overrides.componentShapeKey || 'shape:l1-real-hud',
    skeletonElementCount: 3,
    fields: [
      { name: 'textWidth', type: 'f32', default: 0, byteOffset: 0 },
      { name: 'frameWidth', type: 'f32', default: 116, byteOffset: 4 },
      { name: 'progress', type: 'f32', default: 0, byteOffset: 8 },
      { name: 'content', type: 'u32', default: 0, byteOffset: 0 },
    ],
    slots: overrides.slots || [
      { name: 'timer', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: true },
      { name: 'framed', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: true },
      { name: 'loose', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: false },
    ],
  };
}

function fieldIndex(template, name) {
  return template.fieldMap.get(name).index;
}

function blockOffset(template, name) {
  return template.fieldMap.get(name).blockOffset;
}

function makeSyntheticAdvanceProvider(map, defaultAdvance = 12) {
  return (text) => {
    let sum = 0;
    const advances = [];
    for (const ch of text) {
      const adv = map.has(ch) ? map.get(ch) : defaultAdvance;
      advances.push(adv);
      sum += adv;
    }
    return { width: Math.fround(sum), advances };
  };
}

function makeSumProvider(shaperProvider) {
  return (text, ctx) => {
    const res = shaperProvider(text, ctx);
    return { width: Math.fround(res.width), advances: res.advances };
  };
}

test('src/runtime/slots-update.mjs stays browser-safe pure LF with no node builtins, codecs or dynamic code', () => {
  const buf = fs.readFileSync(SLOTS_UPDATE_PATH);
  assert.equal(buf.includes(13), false, 'no CR bytes (pure LF)');
  const source = buf.toString('utf8');
  assert.doesNotMatch(source, /(?:from|import)\s*['"]node:/);
  assert.doesNotMatch(source, /TextEncoder|TextDecoder/);
  assert.doesNotMatch(source, /(?:^|[^\w$])eval\s*\(/m);
  assert.doesNotMatch(source, /new\s+Function\b/);
});

test('real M72 FontShaper on committed TTF fixture: tabular advances drive L1 for 2:00->1:59 and L2 for real width changes', async () => {
  const wasm = fs.readFileSync(FONT_SHAPER_WASM_PATH);
  const shaper = await loadFontShaper(wasm);
  shaper.openFont(buildMinimalTtf(), { fontSizePx: 24 });
  const advanceProvider = makeSumProvider(shaper.createRuntimeAdvanceProvider());

  const w200 = advanceProvider('2:00').width;
  const w159 = advanceProvider('1:59').width;
  const wLong = advanceProvider('100:00').width;
  assert.ok(Number.isFinite(w200) && w200 > 0);
  assert.equal(w159, w200, 'fixture FontShaper advances give equal width for 2:00 and 1:59');
  assert.notEqual(wLong, w200);

  const metrics = createMetrics();
  const runtime = createRuntime({
    templates: [hudTemplate()],
    advanceProvider,
    metrics,
  });
  const template = runtime.registry.get('l1.real-hud');
  const textWidthIdx = fieldIndex(template, 'textWidth');
  const contentIdx = fieldIndex(template, 'content');
  const twBlock = blockOffset(template, 'textWidth');
  const contentBlock = blockOffset(template, 'content');

  const h = runtime.mountInstance('l1.real-hud', { textWidth: w200 });
  const view = runtime.getInstanceView(h);

  const r1 = runtime.updateTextSlot(h, 'timer', '2:00');
  assert.equal(r1.tier, 1);
  assert.equal(r1.reason, 'ok');
  assert.equal(r1.changed, true);
  assert.equal(r1.width, w200);
  assert.equal(view.f32[textWidthIdx], w200);
  assert.equal(view.u32[contentIdx], r1.contentId);
  runtime.takeDirty(h);

  const r2 = runtime.updateTextSlot(h, 'timer', '1:59');
  assert.equal(r2.tier, 1, 'equal advance sum 2:00 -> 1:59 must stay L1');
  assert.equal(r2.changed, true);
  assert.equal(r2.width, w200);
  assert.notEqual(r2.contentId, r1.contentId);
  assert.equal(view.u32[contentIdx], r2.contentId);
  assert.equal(view.f32[textWidthIdx], w200, 'text width field holds current natural text width');
  assert.deepEqual(r2.dirtyRanges, [[twBlock, twBlock + 4], [contentBlock, contentBlock + 4]]);
  const taken = runtime.takeDirty(h);
  assert.equal(taken.field, true);
  assert.equal(taken.layout, false);
  assert.equal(taken.geom, false);

  const r3 = runtime.updateTextSlot(h, 'timer', '100:00');
  assert.equal(r3.tier, 2, '100:00 has a genuinely wider advance sum -> L2');
  assert.equal(r3.reason, 'width-changed');
  assert.equal(r3.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(r3.changed, false);
  assert.equal(r3.currentWidth, w200);
  assert.equal(r3.nextWidth, wLong);
  assert.equal(view.u32[contentIdx], r2.contentId, 'content untouched on L2 fallback');
  assert.equal(view.f32[textWidthIdx], w200);
  assert.deepEqual(r3.dirtyRanges ?? runtime.getDirty(h).dirtyRanges, []);

  const snap = metrics.snapshot();
  assert.equal(snap.tierCounts.l1, 2);
  assert.equal(snap.tierCounts.l2, 1);
  assert.equal(snap.kernelStepCalls, 0);
  assert.equal(snap.measureTextCalls, 0);
});

test('real M72 FontShaper on Arial (or metric-compatible system font): 2:00 / 1:59 / 5:20 real advances', async (t) => {
  const arialPath = findArialPath();
  if (!arialPath) {
    t.skip('no Arial/LiberationSans TTF found on this host; fixture FontShaper test covers portable path');
    return;
  }
  const wasm = fs.readFileSync(FONT_SHAPER_WASM_PATH);
  const shaper = await loadFontShaper(wasm);
  shaper.openFont(fs.readFileSync(arialPath), { fontSizePx: 24 });
  const advanceProvider = shaper.createRuntimeAdvanceProvider();

  const a200 = advanceProvider('2:00');
  const a159 = advanceProvider('1:59');
  const a520 = advanceProvider('5:20');
  assert.equal(Math.fround(a200.width), Math.fround(a159.width), `'2:00' and '1:59' widths equal (${a200.width} vs ${a159.width})`);
  assert.equal(Math.fround(a200.width), Math.fround(a520.width), `'2:00' and '5:20' widths equal (${a200.width} vs ${a520.width})`);
  const initialWidth = Math.fround(a200.width);
  assert.ok(initialWidth < 116, `Arial 24px '2:00' natural width ${initialWidth} < 116px frame`);

  const runtime = createRuntime({ templates: [hudTemplate()], advanceProvider });
  const h = runtime.mountInstance('l1.real-hud', { textWidth: initialWidth });
  const view = runtime.getInstanceView(h);
  const template = runtime.registry.get('l1.real-hud');
  const textWidthIdx = fieldIndex(template, 'textWidth');

  const r1 = runtime.updateTextSlot(h, 'timer', '2:00');
  assert.equal(r1.tier, 1);
  const r2 = runtime.updateTextSlot(h, 'timer', '1:59');
  assert.equal(r2.tier, 1);
  assert.equal(r2.contentId !== r1.contentId, true);
  assert.equal(view.f32[textWidthIdx], initialWidth);

  // Unconfigured fixed-frame misuse: caller put frame width 116 into fieldIndex while real advances sum to 46.71.
  const hFrame = runtime.mountInstance('l1.real-hud', { textWidth: 116 });
  const rFrame = runtime.updateTextSlot(hFrame, 'timer', '2:00');
  assert.equal(rFrame.tier, 2);
  assert.equal(rFrame.reason, 'width-changed');
  assert.equal(rFrame.currentWidth, 116);
  assert.equal(rFrame.nextWidth, initialWidth);
  assert.equal(runtime.getInstanceView(hFrame).f32[textWidthIdx], 116, 'default mode never overwrites the field with natural width');

  // Explicit frame-bound fixed-frame config (fixedFrameWidth: true) on that 116px slot with REAL FontShaper advances:
  // '2:00' -> '5:20' -> '1:59' all stay L1 (0 kernel_step), frame field stays 116; >116px overflow goes L2.
  const frameDescriptor = hudTemplate({
    templateId: 'l1.real-fixed-116',
    componentShapeKey: 'shape:l1-real-fixed-116',
    slots: [
      {
        name: 'timer',
        type: 'text',
        fieldName: 'textWidth',
        intrinsicWidthIsolation: true,
        fixedFrameWidth: true,
      },
    ],
  });
  const framedRuntime = createRuntime({ templates: [frameDescriptor], advanceProvider });
  const hf = framedRuntime.mountInstance('l1.real-fixed-116', { textWidth: 116 });
  const vf = framedRuntime.getInstanceView(hf);
  const fIdx = fieldIndex(framedRuntime.registry.get('l1.real-fixed-116'), 'textWidth');
  const cIdx = fieldIndex(framedRuntime.registry.get('l1.real-fixed-116'), 'content');

  const s1 = framedRuntime.updateTextSlot(hf, 'timer', '2:00');
  assert.equal(s1.tier, 1);
  assert.equal(s1.writes, 1);
  assert.equal(s1.width, initialWidth);
  assert.equal(vf.f32[fIdx], 116);
  const s2 = framedRuntime.updateTextSlot(hf, 'timer', '5:20');
  assert.equal(s2.tier, 1, "real advances '2:00' -> '5:20' inside 116px frame -> L1");
  assert.equal(s2.writes, 1);
  assert.equal(vf.f32[fIdx], 116);
  assert.equal(vf.u32[cIdx], s2.contentId);
  const s3 = framedRuntime.updateTextSlot(hf, 'timer', '1:59');
  assert.equal(s3.tier, 1, "real advances '5:20' -> '1:59' inside 116px frame -> L1");
  assert.equal(vf.f32[fIdx], 116);
  assert.equal(vf.u32[cIdx], s3.contentId);

  const longW = Math.fround(advanceProvider('2:00:00:00:00').width);
  assert.ok(longW > 116, `long text width ${longW} exceeds 116px`);
  const s4 = framedRuntime.updateTextSlot(hf, 'timer', '2:00:00:00:00');
  assert.equal(s4.tier, 2);
  assert.equal(s4.reason, 'width-exceeds-frame');
  assert.equal(s4.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(s4.nextWidth, longW);
  assert.equal(vf.f32[fIdx], 116);
  assert.equal(vf.u32[cIdx], s3.contentId);
  assert.equal(framedRuntime.snapshotMetrics().kernelStepCalls, 0);

  // Numeric fixedFrameWidth at runtime level is a pure admission cap; main field is a natural-width field.
  const rtFrame = createRuntime({ templates: [hudTemplate()], advanceProvider, fixedFrameWidth: 116 });
  const hr = rtFrame.mountInstance('l1.real-hud', { textWidth: 116 });
  const rr = rtFrame.updateTextSlot(hr, 'timer', '1:59');
  assert.equal(rr.tier, 1);
  assert.equal(rr.writes, 2);
  assert.equal(rtFrame.getInstanceView(hr).f32[textWidthIdx], initialWidth);
});

test('default text-width field semantics: narrow long overflow (or any width delta) falls L2 width-changed without mutating fields', () => {
  const synthetic = makeSyntheticAdvanceProvider(new Map([
    [':', 10],
    ['2', 12],
    ['5', 10],
    ['0', 12],
  ]), 12);
  assert.equal(synthetic('2:00').width, 46);
  assert.equal(synthetic('5:20').width, 44);

  const runtime = createRuntime({ templates: [hudTemplate()], advanceProvider: synthetic });
  const h = runtime.mountInstance('l1.real-hud', { textWidth: 46 });
  const template = runtime.registry.get('l1.real-hud');
  const view = runtime.getInstanceView(h);

  const r1 = runtime.updateTextSlot(h, 'timer', '2:00');
  assert.equal(r1.tier, 1);
  assert.equal(r1.width, 46);

  const r2 = runtime.updateTextSlot(h, 'timer', '5:20');
  assert.equal(r2.tier, 2, '46 -> 44 changes natural width so text-width-field mode routes L2');
  assert.equal(r2.reason, 'width-changed');
  assert.equal(r2.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(r2.currentWidth, 46);
  assert.equal(r2.nextWidth, 44);
  assert.equal(view.f32[fieldIndex(template, 'textWidth')], 46);
  assert.equal(view.u32[fieldIndex(template, 'content')], r1.contentId);

  const h116 = runtime.mountInstance('l1.real-hud', { textWidth: 116 });
  const rOverflow = runtime.updateTextSlot(h116, 'timer', '2222222222222222');
  assert.equal(rOverflow.tier, 2);
  assert.equal(rOverflow.reason, 'width-changed');
  assert.equal(rOverflow.nextWidth, 16 * 12);
  assert.equal(runtime.getInstanceView(h116).f32[fieldIndex(template, 'textWidth')], 116);
});

test('fixedFrameWidth:true on frame-bound text slot: 46px -> 44px L1 keeps frame f32=116, overflow >116 and extra lines fall L2', () => {
  const synthetic = makeSyntheticAdvanceProvider(new Map([
    [':', 10],
    ['2', 12],
    ['5', 10],
    ['0', 12],
  ]), 12);
  const metrics = createMetrics();
  const descriptor = hudTemplate({
    templateId: 'l1.fixed-scalar',
    componentShapeKey: 'shape:l1-fixed-scalar',
    slots: [
      {
        name: 'timer',
        type: 'text',
        fieldName: 'frameWidth',
        intrinsicWidthIsolation: true,
        fixedFrameWidth: true,
      },
    ],
  });
  const runtime = createRuntime({ templates: [descriptor], advanceProvider: synthetic, metrics });
  const template = runtime.registry.get('l1.fixed-scalar');
  const frameIdx = fieldIndex(template, 'frameWidth');
  const contentIdx = fieldIndex(template, 'content');
  const contentBlock = blockOffset(template, 'content');

  const h = runtime.mountInstance('l1.fixed-scalar', { frameWidth: 116 });
  const view = runtime.getInstanceView(h);

  const r1 = runtime.updateTextSlot(h, 'timer', '2:00');
  assert.equal(r1.tier, 1);
  assert.equal(r1.reason, 'ok');
  assert.equal(r1.changed, true);
  assert.equal(r1.width, 46);
  assert.equal(r1.frameWidth, 116);
  assert.equal(r1.writes, 1, 'frame field untouched -> only SET_U32 content write');
  assert.equal(view.f32[frameIdx], 116, 'frame width field stays 116');
  assert.equal(view.u32[contentIdx], r1.contentId);
  assert.deepEqual(r1.dirtyRanges, [[contentBlock, contentBlock + 4]], 'only content field range dirtied, frame range not dirtied');
  runtime.takeDirty(h);

  const r2 = runtime.updateTextSlot(h, 'timer', '5:20');
  assert.equal(r2.tier, 1, 'natural width 46 -> 44 inside 116px fixed frame stays L1');
  assert.equal(r2.width, 44, 'response reports real measured natural width, not frame width');
  assert.notEqual(r2.contentId, r1.contentId);
  assert.equal(view.f32[frameIdx], 116);
  assert.equal(view.u32[contentIdx], r2.contentId);
  assert.deepEqual(r2.dirtyRanges, [[contentBlock, contentBlock + 4]]);
  runtime.takeDirty(h);

  const rSame = runtime.updateTextSlot(h, 'timer', '5:20');
  assert.equal(rSame.tier, 1);
  assert.equal(rSame.reason, 'same-value');
  assert.equal(rSame.changed, false);
  assert.equal(rSame.writes, 0);
  assert.deepEqual(rSame.dirtyRanges, []);
  assert.equal(view.f32[frameIdx], 116);

  const hPerCall = runtime.mountInstance('l1.fixed-scalar', { frameWidth: 116 });
  const perCallRes = updateTextSlot(runtime, hPerCall, 'timer', '5:20', { fixedFrameWidth: true });
  assert.equal(perCallRes.tier, 1, 'per-call options.fixedFrameWidth:true also activates fixed-frame mode');
  assert.equal(perCallRes.width, 44);
  assert.equal(perCallRes.writes, 1);
  assert.equal(runtime.getInstanceView(hPerCall).f32[frameIdx], 116);

  // Width between 116 and 116+tolerance boundaries: overflow beyond 116 -> L2 width-exceeds-frame.
  const longText = '2:00:2:00:2:00'; // 13 glyphs * ~12 = ~154 > 116
  const naturalLong = synthetic(longText).width;
  assert.ok(naturalLong > 116, `naturalLong=${naturalLong} > 116`);
  const beforeContent = view.u32[contentIdx];
  const rOver = runtime.updateTextSlot(h, 'timer', longText);
  assert.equal(rOver.tier, 2);
  assert.equal(rOver.reason, 'width-exceeds-frame');
  assert.equal(rOver.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(rOver.changed, false);
  assert.equal(rOver.frameWidth, 116);
  assert.equal(rOver.nextWidth, naturalLong);
  assert.equal(view.f32[frameIdx], 116);
  assert.equal(view.u32[contentIdx], beforeContent, 'contentId unchanged after overflow rejection');
  assert.equal(runtime.getDirty(h).dirtyRanges.length, 0);

  // Recovery back inside frame goes L1 again (0 kernel_step).
  const rBack = runtime.updateTextSlot(h, 'timer', '5:20');
  assert.equal(rBack.tier, 1);
  assert.equal(view.f32[frameIdx], 116);

  // Line count isolation: narrow multi-line text must NOT slip into L1.
  const rNewline = runtime.updateTextSlot(h, 'timer', '5\n2');
  assert.equal(rNewline.tier, 2);
  assert.equal(rNewline.reason, 'line-count-changed');
  assert.equal(rNewline.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(view.u32[contentIdx], rBack.contentId);
  assert.equal(view.f32[frameIdx], 116);

  const rCrLf = runtime.updateTextSlot(h, 'timer', '5\r\n2');
  assert.equal(rCrLf.tier, 2);
  assert.equal(rCrLf.reason, 'line-count-changed');

  const snap = metrics.snapshot();
  assert.equal(snap.kernelStepCalls, 0);
  assert.equal(snap.measureTextCalls, 0);
});

test('separate frameWidthFieldName + natural text width field: real advances width IS written to textWidth while frame stays 116', () => {
  const synthetic = makeSyntheticAdvanceProvider(new Map([
    [':', 10],
    ['2', 12],
    ['5', 10],
    ['0', 12],
  ]), 12);
  const descriptor = hudTemplate({
    templateId: 'l1.split-width',
    componentShapeKey: 'shape:l1-split-width',
    slots: [
      {
        name: 'timer',
        type: 'text',
        fieldName: 'textWidth',
        contentFieldName: 'content',
        intrinsicWidthIsolation: true,
        frameWidthFieldName: 'frameWidth',
      },
    ],
  });
  const runtime = createRuntime({ templates: [descriptor], advanceProvider: synthetic });
  const template = runtime.registry.get('l1.split-width');
  const textWidthIdx = fieldIndex(template, 'textWidth');
  const frameIdx = fieldIndex(template, 'frameWidth');
  const contentIdx = fieldIndex(template, 'content');
  const twBlock = blockOffset(template, 'textWidth');
  const contentBlock = blockOffset(template, 'content');

  const h = runtime.mountInstance('l1.split-width', { frameWidth: 116, textWidth: 46 });
  const view = runtime.getInstanceView(h);

  const r1 = runtime.updateTextSlot(h, 'timer', '2:00');
  assert.equal(r1.tier, 1);
  assert.equal(view.f32[textWidthIdx], 46);
  assert.equal(view.f32[frameIdx], 116);
  runtime.takeDirty(h);

  const r2 = runtime.updateTextSlot(h, 'timer', '5:20');
  assert.equal(r2.tier, 1, '44px natural width fits inside 116px frame');
  assert.equal(r2.width, 44);
  assert.equal(view.f32[textWidthIdx], 44, 'natural text width field updated to real advances width 44');
  assert.equal(view.f32[frameIdx], 116, 'fixed frame field remains 116');
  assert.deepEqual(r2.dirtyRanges, [[twBlock, twBlock + 4], [contentBlock, contentBlock + 4]]);
  runtime.takeDirty(h);

  const wideInside = '2:00:2'; // '2:00:2' = 12+10+12+12+10+12 = 68px (<= 116)
  const wideWidth = synthetic(wideInside).width;
  assert.equal(wideWidth, 68);
  const r3 = runtime.updateTextSlot(h, 'timer', wideInside);
  assert.equal(r3.tier, 1, 'natural width 44 -> 68 changes, but stays inside fixed frame -> L1');
  assert.equal(view.f32[textWidthIdx], 68, 'real advances width update is NOT dropped');
  assert.equal(view.f32[frameIdx], 116);
  assert.notEqual(view.u32[contentIdx], r2.contentId);

  const overText = '2:00:2:00:2:00';
  const overWidth = synthetic(overText).width;
  assert.ok(overWidth > 116);
  const r4 = runtime.updateTextSlot(h, 'timer', overText);
  assert.equal(r4.tier, 2);
  assert.equal(r4.reason, 'width-exceeds-frame');
  assert.equal(r4.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(r4.nextWidth, overWidth);
  assert.equal(view.f32[textWidthIdx], 68);
  assert.equal(view.f32[frameIdx], 116);

  // Per-call frameWidthFieldName on a plain slot without descriptor config.
  const hPlain = runtime.mountInstance('l1.split-width', { frameWidth: 116, textWidth: 46 });
  const rPlain = runtime.updateTextSlot(hPlain, 'timer', '5:20', { frameWidthFieldName: 'frameWidth' });
  assert.equal(rPlain.tier, 1);
  assert.equal(runtime.getInstanceView(hPlain).f32[frameIdx], 116);
});

test('widthTolerancePx allows bounded tolerance while overflowing tolerance falls L2', () => {
  const advanceProvider = (text) => text.length * 10;
  const descriptor = hudTemplate({
    templateId: 'l1.tolerance',
    componentShapeKey: 'shape:l1-tolerance',
    slots: [
      {
        name: 'timer',
        type: 'text',
        fieldName: 'frameWidth',
        intrinsicWidthIsolation: true,
        fixedFrameWidth: true,
        widthTolerancePx: 10,
      },
    ],
  });
  const runtime = createRuntime({ templates: [descriptor], advanceProvider });
  const template = runtime.registry.get('l1.tolerance');
  const frameIdx = fieldIndex(template, 'frameWidth');

  const h = runtime.mountInstance('l1.tolerance', { frameWidth: 116 });
  const inside = runtime.updateTextSlot(h, 'timer', '123456789012'); // 120 <= 126
  assert.equal(inside.tier, 1);
  assert.equal(inside.width, 120);
  assert.equal(runtime.getInstanceView(h).f32[frameIdx], 116);

  const outside = runtime.updateTextSlot(h, 'timer', '1234567890123'); // 130 > 126
  assert.equal(outside.tier, 2);
  assert.equal(outside.reason, 'width-exceeds-frame');
  assert.equal(outside.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(outside.maxWidth, 126);
  assert.equal(outside.nextWidth, 130);
});

test('fixedLineCount and provider lineCount admission: wrapping line-count changes fall L2 with explicit reason', () => {
  const advanceProvider = (text) => {
    const lines = text.split('\n');
    let maxW = 0;
    for (const line of lines) maxW = Math.max(maxW, line.length * 8);
    return { width: maxW, lineCount: lines.length };
  };
  const descriptor = hudTemplate({
    templateId: 'l1.line-count',
    componentShapeKey: 'shape:l1-line-count',
    slots: [
      {
        name: 'timer',
        type: 'text',
        fieldName: 'frameWidth',
        intrinsicWidthIsolation: true,
        fixedFrameWidth: true,
        fixedLineCount: 2,
      },
    ],
  });
  const runtime = createRuntime({ templates: [descriptor], advanceProvider });
  const h = runtime.mountInstance('l1.line-count', { frameWidth: 116 });
  const view = runtime.getInstanceView(h);
  const contentIdx = fieldIndex(runtime.registry.get('l1.line-count'), 'content');

  const twoLines = runtime.updateTextSlot(h, 'timer', '2:00\n1:59');
  assert.equal(twoLines.tier, 1, 'fixedLineCount=2 admits 2-line result when width fits');
  assert.equal(view.u32[contentIdx], twoLines.contentId);

  const threeLines = runtime.updateTextSlot(h, 'timer', '2:00\n1:59\n5:20');
  assert.equal(threeLines.tier, 2);
  assert.equal(threeLines.reason, 'line-count-changed');
  assert.equal(threeLines.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(view.u32[contentIdx], twoLines.contentId);

  // M26 createTextAdvanceProvider returns NaN when whiteSpace wraps into >1 line -> M20 L2 advance-provider-missing.
  const m26Provider = createTextAdvanceProvider({
    fontKeyId: 1,
    advancesRef: { resolveBaseAdvance: () => 30 },
    advanceResolverArg: 'fontKeyId_cp',
    availWidth: 116,
    fixedWidth: 116,
    intrinsicWidthIsolation: true,
    whiteSpace: 'normal',
  }, {});
  const rM26 = runtime.updateTextSlot(h, 'timer', '2:00 1:59 5:20 2:00', { advanceProvider: m26Provider });
  assert.equal(rM26.tier, 2);
  assert.equal(rM26.reason, 'advance-provider-missing');
  assert.equal(rM26.reasonCode, FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS);
  assert.equal(view.u32[contentIdx], twoLines.contentId);
});

test('fixed-frame mode preserves hard guards: non-isolated, pinned, provider failure, and invalid config', () => {
  const baseSlots = [
    { name: 'okSlot', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: true, fixedFrameWidth: true },
    { name: 'looseSlot', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: false, fixedFrameWidth: true },
  ];
  const descriptor = hudTemplate({ templateId: 'l1.guards', componentShapeKey: 'shape:l1-guards', slots: baseSlots });
  let providerCalls = 0;
  const runtime = createRuntime({
    templates: [descriptor],
    advanceProvider: () => {
      providerCalls += 1;
      return { width: 46.7109375 };
    },
  });

  const hLoose = runtime.mountInstance('l1.guards');
  const loose = runtime.updateTextSlot(hLoose, 'looseSlot', '2:00');
  assert.equal(loose.tier, 2);
  assert.equal(loose.reason, 'text-slot-not-isolated');
  assert.equal(loose.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(providerCalls, 0, 'non-isolated guard runs before advanceProvider');

  const h = runtime.mountInstance('l1.guards', { textWidth: 116 });
  const view = runtime.getInstanceView(h);
  const contentIdx = fieldIndex(runtime.registry.get('l1.guards'), 'content');
  assert.equal(runtime.updateTextSlot(h, 'okSlot', '2:00').tier, 1);

  const miss = runtime.updateTextSlot(h, 'okSlot', '3:00', { advanceProvider: undefined, fixedFrameWidth: true });
  // options.advanceProvider undefined falls back to runtime.advanceProvider; explicit null disables it:
  assert.equal(miss.tier, 1);
  const noProv = runtime.updateTextSlot(h, 'okSlot', '3:00', { advanceProvider: null, fixedFrameWidth: true });
  assert.equal(noProv.tier, 2);
  assert.equal(noProv.reason, 'advance-provider-missing');
  assert.equal(noProv.reasonCode, FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS);

  const nan = runtime.updateTextSlot(h, 'okSlot', '3:00', { advanceProvider: () => NaN });
  assert.equal(nan.tier, 2);
  assert.equal(nan.reason, 'advance-provider-missing');
  assert.equal(nan.reasonCode, FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS);

  const threw = runtime.updateTextSlot(h, 'okSlot', '3:00', { advanceProvider: () => { throw new Error('char miss'); } });
  assert.equal(threw.tier, 2);
  assert.equal(threw.reason, 'advance-provider-error');
  assert.equal(threw.reasonCode, FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS);

  assert.throws(() => runtime.updateTextSlot(h, 'okSlot', '3:00', { frameWidthFieldName: 'missingField' }), /unknown frameWidthFieldName/);
  assert.throws(() => runtime.updateTextSlot(h, 'okSlot', '3:00', { frameWidthFieldName: 'content' }), /must reference an f32 field/);
  assert.throws(() => runtime.updateTextSlot(h, 'okSlot', '3:00', { frameWidthFieldName: '' }), /non-empty string/);
  assert.throws(() => runtime.updateTextSlot(h, 'okSlot', '3:00', { fixedFrameWidth: -5 }), /fixedFrameWidth/);
  assert.throws(() => runtime.updateTextSlot(h, 'okSlot', '3:00', { fixedFrameWidth: NaN }), /fixedFrameWidth/);
  assert.throws(() => runtime.updateTextSlot(h, 'okSlot', '3:00', { widthTolerancePx: -1 }), /widthTolerancePx/);
  assert.throws(() => runtime.updateTextSlot(h, 'okSlot', '3:00', { fixedFrameWidth: 116, fixedLineCount: 0 }), /fixedLineCount/);

  for (const reason of [
    noProv.reason, nan.reason, threw.reason,
  ]) assert.ok(typeof reason === 'string');
  assert.equal(view.f32[fieldIndex(runtime.registry.get('l1.guards'), 'textWidth')], 116);

  for (let i = 0; i < 6; i += 1) runtime.fallbackToL3(h, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  const blocked = runtime.updateTextSlot(h, 'okSlot', '3:00');
  assert.equal(blocked.tier, 3);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.reasonCode, FALLBACK_REASON_CODES.CIRCUIT_OPEN);
});

test('default mode remains 100% unchanged when no fixed-frame config is present', () => {
  const runtime = createRuntime({
    templates: [hudTemplate()],
    advanceProvider: () => ({ width: 46.7109375 }),
  });
  const h = runtime.mountInstance('l1.real-hud', { textWidth: 116 });
  const res = runtime.updateTextSlot(h, 'timer', '2:00', { widthTolerancePx: undefined });
  assert.equal(res.tier, 2);
  assert.equal(res.reason, 'width-changed');
  assert.equal(res.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(res.currentWidth, 116);
  assert.equal(res.nextWidth, Math.fround(46.7109375));

  const equal = runtime.updateTextSlot(h, 'timer', '2:00', { advanceProvider: () => 116 });
  assert.equal(equal.tier, 1);
  assert.equal(equal.writes, 2);
  assert.deepEqual(equal.dirtyRanges, [[0, 4], [blockOffset(runtime.registry.get('l1.real-hud'), 'content'), blockOffset(runtime.registry.get('l1.real-hud'), 'content') + 4]]);
});

test('P1-1 regression: static field ownership never flips write ops based on current numeric width', () => {
  // Reviewer repro 1: numeric fixedFrameWidth is a pure admission cap; main field is always natural text width.
  const charWidth = new Map([['A', 40], ['B', 44], ['C', 30], ['D', 20]]);
  const advanceProvider = (text) => charWidth.get(text) ?? 40;
  const descriptor = hudTemplate({
    templateId: 'l1.static-natural',
    componentShapeKey: 'shape:l1-static-natural',
    slots: [{ name: 'timer', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: true }],
  });
  const runtime = createRuntime({ templates: [descriptor], advanceProvider });
  const template = runtime.registry.get('l1.static-natural');
  const twIdx = fieldIndex(template, 'textWidth');
  const twBlock = blockOffset(template, 'textWidth');
  const contentBlock = blockOffset(template, 'content');

  const h = runtime.mountInstance('l1.static-natural', { textWidth: 40 });
  const view = runtime.getInstanceView(h);
  const expectedWidths = { A: 40, B: 44, C: 30, D: 20 };
  for (const ch of ['A', 'B', 'C', 'D', 'B', 'C']) {
    runtime.takeDirty(h);
    const res = runtime.updateTextSlot(h, 'timer', ch, { fixedFrameWidth: 44 });
    assert.equal(res.tier, 1, `text ${ch} fits within 44px cap`);
    assert.equal(res.writes, 2, `text ${ch} always issues SET_F32 + SET_U32 regardless of current field value`);
    assert.equal(res.width, expectedWidths[ch]);
    assert.equal(res.frameWidth, 44);
    assert.equal(view.f32[twIdx], expectedWidths[ch], `textWidth updated to ${expectedWidths[ch]}`);
    assert.deepEqual(res.dirtyRanges, [[twBlock, twBlock + 4], [contentBlock, contentBlock + 4]]);
  }

  // Numeric fixedFrameWidth as descriptor config behaves identically (never heuristic).
  const descriptor2 = hudTemplate({
    templateId: 'l1.static-natural-desc',
    componentShapeKey: 'shape:l1-static-natural-desc',
    slots: [{ name: 'timer', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: true, fixedFrameWidth: 44 }],
  });
  const rt2 = createRuntime({ templates: [descriptor2], advanceProvider });
  const h2 = rt2.mountInstance('l1.static-natural-desc', { textWidth: 40 });
  for (const [ch, w] of [['B', 44], ['C', 30], ['D', 20]]) {
    const r = rt2.updateTextSlot(h2, 'timer', ch);
    assert.equal(r.tier, 1);
    assert.equal(r.writes, 2);
    assert.equal(rt2.getInstanceView(h2).f32[twIdx], w);
  }

  // Reviewer repro 2: main field stores fixed frame 116. fixedFrameWidth: true keeps it untouched (writes=1 always).
  const hFrame = runtime.mountInstance('l1.static-natural', { textWidth: 116 });
  const vFrame = runtime.getInstanceView(hFrame);
  for (const [ch, w] of [['C', 30], ['B', 44], ['D', 20], ['A', 40]]) {
    runtime.takeDirty(hFrame);
    const r = runtime.updateTextSlot(hFrame, 'timer', ch, { fixedFrameWidth: true });
    assert.equal(r.tier, 1);
    assert.equal(r.writes, 1, 'fixedFrameWidth:true always writes only content');
    assert.equal(r.frameWidth, 116, 'frameWidth bound read from the main field');
    assert.equal(r.width, w);
    assert.equal(vFrame.f32[twIdx], 116, 'frame field stays 116');
    assert.deepEqual(r.dirtyRanges, [[contentBlock, contentBlock + 4]]);
  }

  // Contract distinction: passing numeric { fixedFrameWidth: 120 } on that slot selects numeric-cap natural-width mode,
  // so it writes natural width into the main field per the numeric contract. Callers protecting a frame-stored main field
  // must use fixedFrameWidth: true (or frameWidthFieldName pointing to the main field).
  const rNumericOnFrame = runtime.updateTextSlot(hFrame, 'timer', 'D', { fixedFrameWidth: 120 });
  assert.equal(rNumericOnFrame.tier, 1);
  assert.equal(rNumericOnFrame.writes, 2, 'numeric fixedFrameWidth explicitly selects natural-width field semantics');
  assert.equal(vFrame.f32[twIdx], 20);

  // Same result when frameWidthFieldName explicitly names the main field itself.
  const hNamedSame = runtime.mountInstance('l1.static-natural', { textWidth: 116 });
  const vNamedSame = runtime.getInstanceView(hNamedSame);
  const rNamedSame = runtime.updateTextSlot(hNamedSame, 'timer', 'B', {
    frameWidthFieldName: 'textWidth',
    widthTolerancePx: 10,
  });
  assert.equal(rNamedSame.tier, 1);
  assert.equal(rNamedSame.writes, 1);
  assert.equal(vNamedSame.f32[twIdx], 116);
});

test('P1-2 regression: precedence opts > runtime options > slot descriptor, and per-runtime config isolation on shared registry', () => {
  const advanceProvider = (text) => {
    if (text.startsWith('w150')) return 150;
    if (text === 'w46') return 46;
    return text.length * 10;
  };

  // Precedence: slot descriptor says fixedFrameWidth:100, createRuntime says 200, per-call opts says 140.
  const descPrio = hudTemplate({
    templateId: 'l1.prio',
    componentShapeKey: 'shape:l1-prio',
    slots: [{ name: 'timer', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: true, fixedFrameWidth: 100 }],
  });
  const rtPrio = createRuntime({ templates: [descPrio], advanceProvider, fixedFrameWidth: 200 });
  const templatePrio = rtPrio.registry.get('l1.prio');
  const twIdx = fieldIndex(templatePrio, 'textWidth');

  const hPrio = rtPrio.mountInstance('l1.prio', { textWidth: 150 });
  const rRuntimeWins = rtPrio.updateTextSlot(hPrio, 'timer', 'w150');
  assert.equal(rRuntimeWins.tier, 1, 'runtime fixedFrameWidth:200 overrides slot fixedFrameWidth:100 so 150 <= 200');
  assert.equal(rRuntimeWins.writes, 2);
  assert.equal(rtPrio.getInstanceView(hPrio).f32[twIdx], 150);

  rtPrio.takeDirty(hPrio);
  const rOptsWins = rtPrio.updateTextSlot(hPrio, 'timer', 'w150v2', { fixedFrameWidth: 140 });
  assert.equal(rOptsWins.tier, 2, 'per-call opts fixedFrameWidth:140 overrides runtime 200 so 150 > 140 falls L2');
  assert.equal(rOptsWins.reason, 'width-exceeds-frame');
  assert.equal(rOptsWins.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(rOptsWins.maxWidth, 140);
  assert.equal(rOptsWins.nextWidth, 150);
  assert.deepEqual(rtPrio.getDirty(hPrio).dirtyRanges, [], 'L2 rejection is atomic (no new dirty ranges)');
  assert.equal(rtPrio.getInstanceView(hPrio).f32[twIdx], 150);

  // Nested textSlotFrame also supported at slot and runtime levels, with top-level runtime keys overriding nested runtime keys.
  const rtNested = createRuntime({
    templates: [descPrio],
    advanceProvider,
    textSlotFrame: { fixedFrameWidth: 180 },
  });
  const hN = rtNested.mountInstance('l1.prio', { textWidth: 150 });
  assert.equal(rtNested.updateTextSlot(hN, 'timer', 'w150', { textSlotFrame: { fixedFrameWidth: 155 } }).tier, 1);
  assert.equal(rtNested.updateTextSlot(hN, 'timer', 'w150x', { textSlotFrame: { fixedFrameWidth: 140 } }).tier, 2);

  // Per-runtime isolation on a shared registry: rtC1 registers a template with slot-level fixedFrameWidth: true,
  // rtC2 shares the same registry without passing templates or frame options -> rtC2 stays on default path.
  const reg = createSharedTemplateRegistry();
  const baseDesc = hudTemplate({
    templateId: 'l1.shared-tpl',
    componentShapeKey: 'shape:l1-shared-tpl',
    slots: [{ name: 'timer', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: true }],
  });
  reg.register(baseDesc);

  const descC1 = hudTemplate({
    templateId: 'l1.shared-tpl',
    componentShapeKey: 'shape:l1-shared-tpl',
    slots: [{ name: 'timer', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: true, fixedFrameWidth: true }],
  });
  const rtC1 = createRuntime({ registry: reg, templates: [descC1], advanceProvider });
  const rtC2 = createRuntime({ registry: reg, advanceProvider });
  const rtC3 = createRuntime({ registry: reg, advanceProvider, fixedFrameWidth: 116 });

  const hC1 = rtC1.mountInstance('l1.shared-tpl', { textWidth: 116 });
  const rC1 = rtC1.updateTextSlot(hC1, 'timer', 'w46');
  assert.equal(rC1.tier, 1, 'rtC1 uses its own slot config (fixedFrameWidth:true) -> L1 keeps frame 116');
  assert.equal(rC1.writes, 1);
  assert.equal(rtC1.getInstanceView(hC1).f32[twIdx], 116);

  const hC2 = rtC2.mountInstance('l1.shared-tpl', { textWidth: 116 });
  const rC2 = rtC2.updateTextSlot(hC2, 'timer', 'w46');
  assert.equal(rC2.tier, 2, 'rtC2 has no config and must NOT be polluted by rtC1 slot config');
  assert.equal(rC2.reason, 'width-changed');
  assert.equal(rC2.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(rC2.currentWidth, 116);
  assert.equal(rC2.nextWidth, 46);
  assert.equal(rtC2.getInstanceView(hC2).f32[twIdx], 116);
  assert.deepEqual(rtC2.getDirty(hC2).dirtyRanges, []);

  // Also verify the reverse creation order (unconfigured runtime created BEFORE configured one).
  const rtC4 = createRuntime({ registry: reg, advanceProvider });
  const rtC1Late = createRuntime({ registry: reg, templates: [descC1], advanceProvider });
  const hC4 = rtC4.mountInstance('l1.shared-tpl', { textWidth: 116 });
  assert.equal(rtC4.updateTextSlot(hC4, 'timer', 'w46').reason, 'width-changed');
  assert.equal(rtC4.updateTextSlot(hC4, 'timer', 'w46', { fixedFrameWidth: true }).tier, 1, 'explicit per-call opts still work');
  const hC1L = rtC1Late.mountInstance('l1.shared-tpl', { textWidth: 116 });
  assert.equal(rtC1Late.updateTextSlot(hC1L, 'timer', 'w46').tier, 1);
});

test('P2-1 regression: lineCount Infinity, NaN, fractional, negative or non-number in provider result falls L2 atomically', () => {
  const runtime = createRuntime({
    templates: [hudTemplate()],
    advanceProvider: () => ({ width: 20 }),
  });
  const template = runtime.registry.get('l1.real-hud');
  const twIdx = fieldIndex(template, 'textWidth');
  const contentIdx = fieldIndex(template, 'content');
  const h = runtime.mountInstance('l1.real-hud', { textWidth: 116 });
  const view = runtime.getInstanceView(h);

  const first = runtime.updateTextSlot(h, 'timer', 'ok', {
    fixedFrameWidth: true,
    advanceProvider: () => ({ width: 20, lineCount: 1 }),
  });
  assert.equal(first.tier, 1);
  runtime.takeDirty(h);

  const badCounts = [
    [Infinity, 'line-count-invalid'],
    [NaN, 'line-count-invalid'],
    [1.5, 'line-count-invalid'],
    [-1, 'line-count-invalid'],
    [0, 'line-count-invalid'],
    ['2', 'line-count-invalid'],
    [null, 'line-count-invalid'],
    [2, 'line-count-changed'],
  ];
  for (const [lc, expectedReason] of badCounts) {
    const res = runtime.updateTextSlot(h, 'timer', `lc-${String(lc)}`, {
      fixedFrameWidth: true,
      advanceProvider: () => ({ width: 20, lineCount: lc }),
    });
    assert.equal(res.tier, 2, `lineCount=${String(lc)} must fall L2`);
    assert.equal(res.reason, expectedReason, `lineCount=${String(lc)} reason`);
    assert.equal(res.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
    assert.equal(res.changed, false);
    assert.equal(view.f32[twIdx], 116, 'frame field unchanged after rejection');
    assert.equal(view.u32[contentIdx], first.contentId, 'contentId unchanged after rejection');
    assert.deepEqual(runtime.getDirty(h).dirtyRanges, [], 'no dirty ranges produced by rejection');
  }

  const goodAgain = runtime.updateTextSlot(h, 'timer', 'ok2', {
    fixedFrameWidth: true,
    advanceProvider: () => ({ width: 20, lineCount: 1 }),
  });
  assert.equal(goodAgain.tier, 1);
});
