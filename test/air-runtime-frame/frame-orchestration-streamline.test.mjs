// M25 runtime frame orchestration streamlining: clean-frame and render-only
// frame paths must skip no-op style/layout phases, unused clock reads, and
// plan-derived diagnostics recomputation while preserving the M1275 text
// mutation check, the M1400 provider rebind rules and the M1493 dirty path.
// Pure Node; helpers are self-contained in this file.
import test from 'node:test';
import assert from 'node:assert/strict';

import { DIRTY, validateDiagnosticsSnapshot } from '../../src/air-contracts/index.mjs';
import { AIR_PLAN_ANIMATION_META } from '../air-runtime/oracle/render-plan-oracle.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

function createRig(options = {}) {
  const textNode = { nodeType: 3, nodeId: 20, textContent: 'Score 10' };
  const childNode = { nodeType: 1, nodeId: 11, tagName: 'DIV', childNodes: [textNode] };
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [childNode] };
  textNode.parentNode = childNode;
  childNode.parentNode = root;

  const styles = new Map([
    [root, { bgColor: [0.1, 0.1, 0.2, 1], radius: 4 }],
    [childNode, { bgColor: [0.8, 0.2, 0.2, 1], color: [1, 1, 1, 1], overflowX: 'hidden' }],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [childNode, { x: 10, y: 10, width: 80, height: 24 }],
    [textNode, { x: 12, y: 14, width: 60, height: 16 }],
  ]);

  const counts = {
    resolveTree: 0,
    resolveDirty: 0,
    expandDirty: 0,
    layoutTree: 0,
    textLayout: 0,
    layoutText: 0,
    drawPlan: 0,
    beginFrame: 0,
    endFrame: 0,
    upload: 0,
    composite: 0,
    published: 0,
  };

  let nowCalls = 0;
  let clockValue = 1000;
  const nowReads = [];
  const now = () => {
    nowCalls += 1;
    clockValue += 1;
    nowReads.push(clockValue);
    return clockValue;
  };

  const styleResolver = {
    styleOf: (node) => styles.get(node) || null,
    resolveTree() {
      counts.resolveTree += 1;
      return true;
    },
    resolveDirty() {
      counts.resolveDirty += 1;
      return true;
    },
    expandDirty(records) {
      counts.expandDirty += 1;
      return records.slice();
    },
  };

  const layoutEngine = options.layoutEngine || {
    layoutTree() {
      counts.layoutTree += 1;
      return { layoutOf: (node) => boxes.get(node) || null };
    },
  };

  const fontEngine = options.noFontEngine ? null : {
    layoutTree() {
      counts.textLayout += 1;
    },
    layoutText(node) {
      counts.layoutText += 1;
      if (!node || node.nodeType !== 3) return null;
      return {
        runs: [{
          text: node.textContent,
          rect: [12, 14, 60, 16],
          glyphs: [
            { rect: [12, 14, 8, 16], uvs: [0, 0, 0.1, 1], textureRef: 1 },
            { rect: [20, 14, 8, 16], uvs: [0.1, 0, 0.2, 1], textureRef: 1 },
          ],
        }],
      };
    },
  };

  const rendererState = { failDraw: false };
  const renderer = options.noRenderer ? null : {
    beginFrame() {
      counts.beginFrame += 1;
    },
    drawPlan(input) {
      counts.drawPlan += 1;
      if (rendererState.failDraw) throw new Error('draw failed');
      return { drawCalls: 1, instanceCount: input.count, drawMs: 0.5, textureUploads: 0 };
    },
    endFrame() {
      counts.endFrame += 1;
    },
  };

  const textureManager = options.withTextureManager ? {
    sync() {
      counts.upload += 1;
      return { textureUploads: 1, uploadMs: 0.25 };
    },
  } : null;

  const compositePlans = [];
  const composite = options.withComposite ? {
    composite(ctx) {
      counts.composite += 1;
      compositePlans.push(ctx.plan);
    },
  } : null;

  const deps = {
    styleResolver,
    layoutEngine,
    viewport: { width: 320, height: 240, dpr: 2 },
    now,
    publishDiagnostics() {
      counts.published += 1;
    },
  };
  if (fontEngine) deps.fontEngine = fontEngine;
  if (renderer) deps.renderer = renderer;
  if (textureManager) deps.textureManager = textureManager;
  if (composite) deps.composite = composite;
  if (options.keyframesOf) deps.keyframesOf = options.keyframesOf;

  const runtime = createAirRuntime(deps);
  runtime.init({ root });

  return {
    runtime,
    deps,
    root,
    childNode,
    textNode,
    boxes,
    counts,
    rendererState,
    compositePlans,
    nowCalls: () => nowCalls,
    nowReads: () => nowReads,
    resetClockProbe: () => {
      nowCalls = 0;
      nowReads.length = 0;
    },
  };
}

test('M25 clean frame: no style/layout/build/draw/publish work and zero clock reads', () => {
  const rig = createRig();
  const first = rig.runtime.renderFrame(16);
  assert.equal(first.rendered, true, first.error || 'first frame failed');
  assert.equal(rig.counts.resolveTree, 1);
  assert.equal(rig.counts.layoutTree, 1);
  assert.equal(rig.counts.drawPlan, 1);

  const before = { ...rig.counts };
  rig.resetClockProbe();
  const clean = rig.runtime.renderFrame(32);
  assert.deepEqual(clean, { rendered: false, reason: 'clean' });
  assert.equal(rig.nowCalls(), 0, 'clean frame must not read the clock');
  assert.deepEqual(rig.counts, before, 'clean frame must not run resolver/layout/build/draw/publish hooks');
  const stats = rig.runtime.getStats();
  assert.equal(stats.framesAttempted, 2);
  assert.equal(stats.renderedFrames, 1);
  assert.equal(stats.planBuilds, 1);
});

test('M25 clean frame still rebinds on a provider version bump or provider identity change', () => {
  const rig = createRig();
  assert.equal(rig.runtime.renderFrame(16).rendered, true);
  assert.equal(rig.runtime.renderFrame(32).reason, 'clean');

  rig.deps.layoutEngine.version = 1;
  const bumped = rig.runtime.renderFrame(48);
  assert.equal(bumped.rendered, true, bumped.error || 'version-bump frame failed');
  assert.equal(bumped.renderOnly, true, 'provider version change rebuilds render-only without style/layout');
  assert.equal(bumped.layoutMs, null);
  let stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 2);
  assert.equal(stats.layoutCount, 1);
  assert.equal(rig.counts.resolveTree, 1);
  assert.equal(rig.counts.layoutTree, 1);
  assert.equal(rig.runtime.renderFrame(64).reason, 'clean', 'unchanged provider snapshot is reused');

  const layoutTextBefore = rig.counts.layoutText;
  rig.deps.fontEngine = {
    layoutTree() {
      rig.counts.textLayout += 1;
    },
    layoutText(node) {
      rig.counts.layoutText += 1;
      if (!node || node.nodeType !== 3) return null;
      return { runs: [{ text: node.textContent, rect: [12, 14, 60, 16], glyphs: [] }] };
    },
  };
  const replaced = rig.runtime.renderFrame(80);
  assert.equal(replaced.rendered, true, replaced.error || 'provider-replacement frame failed');
  assert.equal(replaced.renderOnly, true);
  stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 3, 'replaced font engine forces a plan rebuild');
  assert.equal(stats.layoutCount, 1, 'replacement still skips layout');
  assert.ok(rig.counts.layoutText > layoutTextBefore, 'rebuild consumed the replacement provider');
  assert.equal(rig.counts.resolveTree, 1);
});

test('M25 render-only reuse frame skips style/layout and unused clock reads while preserving diagnostics', () => {
  const rig = createRig();
  const first = rig.runtime.renderFrame(16);
  assert.equal(first.rendered, true, first.error || 'first frame failed');
  const firstDiag = rig.runtime.getDiagnostics();
  assert.ok(firstDiag.drawnGlyphs > 0, 'first plan emits glyph items');
  assert.ok(firstDiag.renderedRuns.some((run) => run.kind === 'text'));

  const before = { ...rig.counts };
  rig.resetClockProbe();
  const request = rig.runtime.markRenderOnlyDirty('overlay');
  assert.equal(request.accepted, true);
  const reuse = rig.runtime.renderFrame(32);
  assert.equal(reuse.rendered, true, reuse.error || 'reuse frame failed');
  assert.equal(reuse.renderOnly, true);
  assert.equal(reuse.layoutMs, null, 'render-only frame reports no layout timing');
  assert.equal(reuse.uploadMs, null, 'no texture manager: upload timing stays null');
  assert.equal(reuse.drawMs, 0.5, 'renderer drawMs passthrough');
  assert.equal(rig.nowCalls(), 5, 'clock reads only frame start, build start/end, draw start and frame end');

  assert.equal(rig.counts.resolveTree, before.resolveTree);
  assert.equal(rig.counts.resolveDirty, before.resolveDirty);
  assert.equal(rig.counts.layoutTree, before.layoutTree);
  assert.equal(rig.counts.textLayout, before.textLayout);
  assert.equal(rig.counts.layoutText, before.layoutText);
  assert.equal(rig.counts.expandDirty, before.expandDirty);
  assert.equal(rig.counts.drawPlan, before.drawPlan + 1);
  assert.equal(rig.counts.beginFrame, before.beginFrame + 1);
  assert.equal(rig.counts.endFrame, before.endFrame + 1);
  assert.equal(rig.counts.upload, 0);

  const stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 1);
  assert.equal(stats.planReuses, 1);
  assert.equal(stats.layoutCount, 1);
  assert.equal(stats.renderOnlyFrames, 1);
  assert.equal(stats.stickyDisplacedNodes, 0);
  assert.equal(rig.runtime.getStickyDisplacements(), null);

  const secondDiag = rig.runtime.getDiagnostics();
  assert.equal(validateDiagnosticsSnapshot(secondDiag).ok, true);
  assert.equal(secondDiag.frameCount, 2);
  assert.equal(secondDiag.layoutCount, 1);
  assert.equal(secondDiag.lastFrame.layoutMs, null);
  assert.equal(secondDiag.lastFrame.uploadMs, null);
  assert.equal(secondDiag.lastFrame.drawMs, 0.5);
  assert.equal(typeof secondDiag.lastFrame.buildMs, 'number');
  assert.deepEqual(secondDiag.renderedRuns, firstDiag.renderedRuns, 'reused plan keeps identical rendered runs');
  assert.equal(secondDiag.drawnBoxes, firstDiag.drawnBoxes);
  assert.equal(secondDiag.drawnTextRuns, firstDiag.drawnTextRuns);
  assert.equal(secondDiag.drawnGlyphs, firstDiag.drawnGlyphs);
});

test('M25 minimal runtime render-only reuse skips layout/upload/draw clock reads', () => {
  const rig = createRig({ noRenderer: true });
  const first = rig.runtime.renderFrame(16);
  assert.equal(first.rendered, true, first.error || 'first frame failed');
  assert.equal(typeof first.layoutMs, 'number');
  assert.equal(typeof first.buildMs, 'number');
  assert.equal(first.uploadMs, null);
  assert.equal(first.drawMs, null);
  const firstDiag = rig.runtime.getDiagnostics();

  rig.resetClockProbe();
  rig.runtime.markRenderOnlyDirty();
  const reuse = rig.runtime.renderFrame(32);
  assert.equal(reuse.rendered, true, reuse.error || 'reuse frame failed');
  assert.equal(reuse.renderOnly, true);
  assert.equal(reuse.layoutMs, null);
  assert.equal(reuse.uploadMs, null);
  assert.equal(reuse.drawMs, null);
  assert.equal(reuse.instanceCount, first.instanceCount, 'packed instance count is preserved on reuse');
  assert.equal(rig.nowCalls(), 4, 'clock reads only frame start, build start/end and frame end');
  assert.equal(rig.counts.layoutTree, 1);
  assert.equal(rig.counts.resolveTree, 1);
  assert.equal(rig.counts.drawPlan, 0);
  const stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 1);
  assert.equal(stats.planReuses, 1);
  assert.equal(stats.layoutCount, 1);
  const secondDiag = rig.runtime.getDiagnostics();
  assert.deepEqual(secondDiag.renderedRuns, firstDiag.renderedRuns);
  assert.equal(secondDiag.drawnGlyphs, firstDiag.drawnGlyphs);
});

test('M25 dirty frame rebuilds and refreshes cached diagnostics for the next reuse', () => {
  const rig = createRig();
  assert.equal(rig.runtime.renderFrame(16).rendered, true);
  rig.runtime.markRenderOnlyDirty();
  assert.equal(rig.runtime.renderFrame(32).rendered, true);
  assert.equal(rig.runtime.getStats().planReuses, 1);
  const reuseDiag = rig.runtime.getDiagnostics();

  rig.runtime.handleDirty([{ node: rig.childNode, mask: DIRTY.STYLE }]);
  const rebuild = rig.runtime.renderFrame(48);
  assert.equal(rebuild.rendered, true, rebuild.error || 'rebuild frame failed');
  assert.equal(rebuild.renderOnly, false);
  assert.equal(typeof rebuild.layoutMs, 'number', 'dirty frame ran layout');
  let stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 2);
  assert.equal(stats.planReuses, 1);
  assert.equal(stats.layoutCount, 2);
  assert.equal(rig.counts.resolveDirty, 1);
  const rebuildDiag = rig.runtime.getDiagnostics();
  assert.equal(rebuildDiag.frameCount, 3);
  assert.equal(rebuildDiag.layoutCount, 2);
  assert.deepEqual(rebuildDiag.renderedRuns, reuseDiag.renderedRuns);

  rig.runtime.markRenderOnlyDirty();
  const reuse2 = rig.runtime.renderFrame(64);
  assert.equal(reuse2.rendered, true, reuse2.error || 'second reuse frame failed');
  assert.equal(reuse2.renderOnly, true);
  stats = rig.runtime.getStats();
  assert.equal(stats.planBuilds, 2);
  assert.equal(stats.planReuses, 2);
  assert.equal(stats.layoutCount, 2);
  const reuse2Diag = rig.runtime.getDiagnostics();
  assert.deepEqual(reuse2Diag.renderedRuns, rebuildDiag.renderedRuns);
  assert.equal(reuse2Diag.drawnGlyphs, rebuildDiag.drawnGlyphs);
});

test('M25 repeated clean scans still detect direct text-content mutation without a dirty record', () => {
  const rig = createRig();
  assert.equal(rig.runtime.renderFrame(16).rendered, true);
  assert.equal(rig.runtime.renderFrame(32).reason, 'clean');
  assert.equal(rig.runtime.renderFrame(48).reason, 'clean');

  rig.textNode.textContent = 'Score 99';
  const changed = rig.runtime.renderFrame(64);
  assert.equal(changed.rendered, true, changed.error || 'changed-text frame failed');
  assert.equal(changed.renderOnly, false, 'text change promotes style+layout dirty');
  const stats = rig.runtime.getStats();
  assert.equal(stats.layoutCount, 2);
  assert.equal(rig.counts.layoutTree, 2);
  assert.equal(rig.counts.textLayout, 2);
  const diag = rig.runtime.getDiagnostics();
  const textRun = diag.renderedRuns.find((run) => run.kind === 'text');
  assert.ok(textRun, 'changed text still emits a text run');
  assert.equal(textRun.text, 'Score 99');
});

test('M25 build frame samples the animation clock once (planTimeMs reused for animationTimeMs)', () => {
  const rig = createRig({
    withComposite: true,
    keyframesOf: (name) => (name === 'pulse'
      ? [{ offset: 0, declarations: { opacity: '0' } }, { offset: 1, declarations: { opacity: '1' } }]
      : null),
  });
  rig.deps.styleResolver.styleOf = (node) => (node === rig.childNode
    ? { bgColor: [0.8, 0.2, 0.2, 1], color: [1, 1, 1, 1], opacity: 0.5, animation: 'pulse 1s linear infinite' }
    : { bgColor: [0.1, 0.1, 0.2, 1], radius: 4 });

  rig.resetClockProbe();
  const result = rig.runtime.renderFrame();
  assert.equal(result.rendered, true, result.error || 'animation frame failed');
  const reads = rig.nowReads();
  assert.equal(rig.nowCalls(), 9,
    'build frame reads the clock only frameStart, layout start/end, planTimeMs, build start/end, draw start, frameMs and firstFrameMs');
  assert.ok(reads.length >= 4);
  const plan = rig.compositePlans.at(-1);
  const animMeta = plan && plan[AIR_PLAN_ANIMATION_META];
  assert.ok(animMeta, 'plan carries animation sampling metadata');
  assert.equal(animMeta.timeMs, reads[3], 'animationTimeMs uses the frame plan clock sample, not a later re-read');
  assert.ok(animMeta.runningCount >= 1, 'infinite animation is sampled as running');
});

test('M25 upload and draw clock probes stay measured when their hooks exist', () => {
  const rig = createRig({ withTextureManager: true });
  rig.resetClockProbe();
  const first = rig.runtime.renderFrame(16);
  assert.equal(first.rendered, true, first.error || 'first frame failed');
  assert.equal(first.uploadMs, 0.25, 'texture manager uploadMs passthrough');
  assert.equal(first.drawMs, 0.5, 'renderer drawMs passthrough');
  assert.equal(typeof first.buildMs, 'number');
  assert.equal(typeof first.frameMs, 'number');
  assert.equal(rig.counts.upload, 1);
  assert.equal(rig.counts.drawPlan, 1);
});
