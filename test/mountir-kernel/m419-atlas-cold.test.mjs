// M432 (M419 O1/O2): atlas cold-bake low-risk optimizations.
// O1: buildGlyphAtlas records the ordered used code-point list on the metrics table
// when the plan has native pages; the first ensureNativeGlyphPages call reuses it
// instead of rescanning bundle/instances (the DPR2 second full scan). The handoff is
// one-shot, so later mounts scan their own instances; options.usedCodePoints lets a
// caller pass the mount's used set explicitly. Native page output must stay
// byte-identical to the rescan path.
// O2: options.skipClearRect drops the redundant clearRect on a freshly created canvas
// (transparent black by spec). Default keeps the call (m318 pins it); the opt-in arm
// must produce identical measure/fill/advance output.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  ATLAS_BASE_HEIGHT,
  ATLAS_HEIGHT,
  ATLAS_MAX_WIDTH,
  ATLAS_WIDTH,
  buildGlyphAtlas,
  collectTextFontSizes,
  collectUsedGlyphCodePoints,
  createFallbackGlyphMetrics,
  ensureNativeGlyphPages,
  nativeAtlasFont,
  resolveNativeGlyphPlan,
} from '../../prototypes/mountir/text-atlas.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import {
  buildDeckCardInstances,
  buildDeckShellInstances,
  buildHudInstances,
  createFullSceneBundle,
} from '../../prototypes/mountir/presets.mjs';

function fullSceneFixture() {
  const raw = createFullSceneBundle();
  const bundle = normalizeBundle(raw);
  const instances = [
    ...buildDeckShellInstances(),
    ...buildDeckCardInstances({ count: 22 }),
    ...buildHudInstances({ handCount: 5 }),
  ];
  const used = collectUsedGlyphCodePoints(bundle, instances);
  assert.equal(used.size, 11, 'full-scene preset subset is the 11 digits/punctuation glyphs');
  const nativePlan = resolveNativeGlyphPlan({ fontSizes: [...collectTextFontSizes(raw)], dpr: 2 });
  assert.equal(nativePlan.ok, true);
  assert.equal(nativePlan.maxPageIndex, 4);
  return { bundle, instances, used, nativePlan };
}

function makeRecordingCtx() {
  const calls = { clearRect: [], measureText: [], fillText: [] };
  const ctx = {
    calls,
    font: '',
    fillStyle: '',
    textBaseline: '',
    textAlign: '',
    clearRect(x, y, w, h) { calls.clearRect.push([x, y, w, h]); },
    measureText(ch) {
      calls.measureText.push({ ch, font: ctx.font });
      return { width: 8 + (String(ch).charCodeAt(0) % 7) };
    },
    fillText(ch, x, y) { calls.fillText.push({ ch, x, y, font: ctx.font }); },
  };
  return ctx;
}

function withFakeDom(dpr, fn) {
  const prev = { window: globalThis.window, document: globalThis.document };
  globalThis.window = { devicePixelRatio: dpr };
  globalThis.document = {
    createElement(tag) {
      const canvas = {
        tag,
        width: 0,
        height: 0,
        style: {},
        ctx: null,
        getContext(kind) {
          if (kind !== '2d') return null;
          if (!this.ctx) this.ctx = makeRecordingCtx();
          return this.ctx;
        },
      };
      return canvas;
    },
  };
  try {
    return fn();
  } finally {
    if (prev.window === undefined) delete globalThis.window;
    else globalThis.window = prev.window;
    if (prev.document === undefined) delete globalThis.document;
    else globalThis.document = prev.document;
  }
}

function poisonedBundle(label) {
  const boom = () => { throw new Error(`scan trap: bundle accessed during ${label}`); };
  return new Proxy({}, { get: boom, has: boom, ownKeys: boom, getOwnPropertyDescriptor: boom });
}

function poisonedInstances(label) {
  const boom = () => { throw new Error(`scan trap: instances accessed during ${label}`); };
  return new Proxy([], { get: boom, has: boom, ownKeys: boom, getOwnPropertyDescriptor: boom });
}

function bakeDigest(build, { includeClears = false } = {}) {
  const state = build.metrics.nativePagesState;
  const payload = {
    width: build.canvas.width,
    height: build.canvas.height,
    clears: includeClears ? build.ctx.calls.clearRect : null,
    measures: build.ctx.calls.measureText,
    fills: build.ctx.calls.fillText,
    advances: Array.from(build.metrics.advances),
    bakedSlots: Array.from(build.metrics.bakedSlots),
    measureTextCallsAtBuild: build.metrics.measureTextCallsAtBuild,
    pages: state
      ? [...state.pages.values()].map((p) => ({
        P: p.P,
        pageIndex: p.pageIndex,
        slotBase: p.slotBase,
        baked: Array.from(p.baked),
        fillTextCalls: p.fillTextCalls,
      }))
      : null,
    nativeFillTextCalls: state ? state.nativeFillTextCalls : null,
    glyphCount: build.segments.glyphCount,
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

test('M432 O1: buildGlyphAtlas hands its used set to ensureNativeGlyphPages and matches the rescan path', () => {
  const { bundle, instances, used, nativePlan } = fullSceneFixture();
  const usedArray = [...used];
  const result = withFakeDom(2, () => {
    // Reuse arm: build records the ordered used set; ensureNativeGlyphPages consumes it.
    const reuse = buildGlyphAtlas(used, { nativePlan });
    assert.deepEqual(
      reuse.metrics.buildUsedGlyphCodePoints.slice().sort((a, b) => a - b),
      usedArray.slice().sort((a, b) => a - b),
      'build records the used code-point set on metrics',
    );
    assert.equal(reuse.ctx.calls.fillText.length, used.size, 'base page bakes the used subset');
    assert.equal(ensureNativeGlyphPages(reuse.metrics, { bundle, instancesData: instances }), nativePlan);
    assert.equal('buildUsedGlyphCodePoints' in reuse.metrics, false, 'handoff is consumed once');

    // Control arm: same fixture, cache removed so ensureNativeGlyphPages rescans.
    const control = buildGlyphAtlas(used, { nativePlan });
    delete control.metrics.buildUsedGlyphCodePoints;
    assert.equal(ensureNativeGlyphPages(control.metrics, { bundle, instancesData: instances }), nativePlan);

    return { reuse, control };
  });

  // Both arms bake 11 base + 4 pages x 11 native glyphs in the same order.
  for (const build of [result.reuse, result.control]) {
    const native = build.ctx.calls.fillText.slice(11);
    assert.equal(native.length, 4 * 11, '4 native pages x 11 glyphs');
    assert.equal(build.metrics.nativePagesState.nativeFillTextCalls, 44);
    assert.equal(build.metrics.nativePagesState.pages.size, 4);
    const fonts = new Set(native.map((c) => c.font));
    assert.deepEqual(
      [...fonts].sort(),
      [nativeAtlasFont(32), nativeAtlasFont(36), nativeAtlasFont(40), nativeAtlasFont(44)].sort(),
    );
  }
  assert.deepEqual(result.reuse.ctx.calls.fillText, result.control.ctx.calls.fillText, 'native fill order identical');
  assert.deepEqual(result.reuse.ctx.calls.measureText, result.control.ctx.calls.measureText, 'measureText identical');
  assert.deepEqual(result.reuse.metrics.advances, result.control.metrics.advances, 'advances identical');
  assert.deepEqual(result.reuse.metrics.bakedSlots, result.control.metrics.bakedSlots, 'baked slots identical');
  assert.equal(bakeDigest(result.reuse), bakeDigest(result.control), 'bake product hash identical to rescan path');
});

test('M432 O1: reuse path performs no bundle/instances scan; missing handoff still scans (teeth)', () => {
  const { bundle, instances, used, nativePlan } = fullSceneFixture();
  withFakeDom(2, () => {
    const reuse = buildGlyphAtlas(used, { nativePlan });
    const callsBefore = reuse.ctx.calls.fillText.length;
    const trapBundle = poisonedBundle('reuse');
    const trapInstances = poisonedInstances('reuse');
    assert.equal(ensureNativeGlyphPages(reuse.metrics, { bundle: trapBundle, instancesData: trapInstances }), nativePlan);
    assert.equal(reuse.ctx.calls.fillText.length, callsBefore + 44, 'cached set baked all native pages');

    // Negative control: without the handoff the same poison must throw, proving the
    // poison catches a scan and the test above is not vacuous.
    const noHandoff = buildGlyphAtlas(used, { nativePlan });
    delete noHandoff.metrics.buildUsedGlyphCodePoints;
    assert.throws(
      () => ensureNativeGlyphPages(noHandoff.metrics, { bundle: trapBundle, instancesData: trapInstances }),
      /scan trap: bundle accessed/,
      'bundle scan is observable when the handoff is absent',
    );

    // Instances trap catches a scan when the bundle has no templates to walk.
    const instancesOnly = buildGlyphAtlas(used, { nativePlan });
    delete instancesOnly.metrics.buildUsedGlyphCodePoints;
    assert.throws(
      () => ensureNativeGlyphPages(instancesOnly.metrics, { bundle: { templates: {} }, instancesData: poisonedInstances('control') }),
      /scan trap: instances accessed/,
      'instances scan is observable when the handoff is absent',
    );
  });
});

test('M432 O1: handoff is one-shot; later mounts rescan; explicit usedCodePoints wins', () => {
  const { bundle, instances, used, nativePlan } = fullSceneFixture();
  withFakeDom(2, () => {
    const build = buildGlyphAtlas(used, { nativePlan });
    const baseFills = build.ctx.calls.fillText.length;
    ensureNativeGlyphPages(build.metrics, { bundle, instancesData: instances });
    assert.equal(build.ctx.calls.fillText.length, baseFills + 44);

    // Second mount with an extra glyph 'Z': no stale handoff, so it rescans and
    // bakes the new glyph into every native page.
    const instancesWithZ = [...instances, { template: 'battleHud', slots: { timer: 'Z' } }];
    const usedWithZ = collectUsedGlyphCodePoints(bundle, instancesWithZ);
    assert.ok(usedWithZ.has('Z'.charCodeAt(0)), 'second mount uses a new glyph');
    const before = build.ctx.calls.fillText.length;
    ensureNativeGlyphPages(build.metrics, { bundle, instancesData: instancesWithZ });
    const extra = build.ctx.calls.fillText.slice(before);
    assert.equal(extra.length, 4, 'second mount bakes the new glyph on 4 native pages');
    assert.ok(extra.every((c) => c.ch === 'Z'));
    assert.equal(build.metrics.nativePagesState.nativeFillTextCalls, 44 + 4);

    // Explicit usedCodePoints: skips scanning entirely, even with a poisoned bundle.
    const explicit = buildGlyphAtlas(new Set([0x5a]), { nativePlan });
    const baseBefore = explicit.ctx.calls.fillText.length;
    const explicitMetrics = {
      ...createFallbackGlyphMetrics(),
      nativeDpr: 2,
      precomputedNativePlan: nativePlan,
      atlasCtx: explicit.ctx,
    };
    ensureNativeGlyphPages(explicitMetrics, {
      bundle: poisonedBundle('explicit'),
      instancesData: poisonedInstances('explicit'),
      usedCodePoints: new Set([0x5a]),
    });
    const zFills = explicit.ctx.calls.fillText.slice(baseBefore);
    assert.equal(zFills.length, 4, 'explicit used set baked one glyph on 4 native pages');
    assert.ok(zFills.every((c) => c.ch === 'Z'));

    // Explicit empty set means "nothing used": no scan and no native fill.
    const empty = buildGlyphAtlas(new Set([0x5a]), { nativePlan });
    const emptyMetrics = {
      ...createFallbackGlyphMetrics(),
      nativeDpr: 2,
      precomputedNativePlan: nativePlan,
      atlasCtx: empty.ctx,
    };
    const beforeEmpty = empty.ctx.calls.fillText.length;
    ensureNativeGlyphPages(emptyMetrics, {
      bundle: poisonedBundle('empty'),
      instancesData: poisonedInstances('empty'),
      usedCodePoints: new Set(),
    });
    assert.equal(empty.ctx.calls.fillText.length, beforeEmpty, 'empty explicit used set bakes no native glyphs');
  });
});

test('M432 O1 DPR variants: odd DPR and base-only plans record no handoff and never scan', () => {
  const { bundle, instances, used } = fullSceneFixture();
  const oddPlan = resolveNativeGlyphPlan({ fontSizes: [16, 18, 20, 22, 24], dpr: 1 });
  assert.equal(oddPlan.ok, false);

  const odd = withFakeDom(1, () => {
    const build = buildGlyphAtlas(used, { nativePlan: oddPlan });
    assert.equal(build.canvas.width, ATLAS_WIDTH);
    assert.equal(build.canvas.height, ATLAS_BASE_HEIGHT);
    assert.equal('buildUsedGlyphCodePoints' in build.metrics, false, 'no handoff recorded without native pages');
    const before = build.ctx.calls.fillText.length;
    const plan = ensureNativeGlyphPages(build.metrics, {
      bundle: poisonedBundle('odd-dpr'),
      instancesData: poisonedInstances('odd-dpr'),
    });
    assert.equal(plan, null, 'odd DPR returns no plan and never touches bundle/instances');
    assert.equal(build.ctx.calls.fillText.length, before, 'odd DPR bakes no native page');
    return build;
  });
  assert.equal(odd.ctx.calls.fillText.length, 11, 'odd DPR keeps the 11-glyph base bake');

  // DPR2 but only the 48px base page is eligible (fontSizes [24]): plan ok with
  // maxPageIndex 0, no native page and no handoff/scan.
  const baseOnlyPlan = resolveNativeGlyphPlan({ fontSizes: [24], dpr: 2 });
  assert.equal(baseOnlyPlan.ok, true);
  assert.equal(baseOnlyPlan.maxPageIndex, 0);
  withFakeDom(2, () => {
    const build = buildGlyphAtlas(used, { nativePlan: baseOnlyPlan });
    assert.equal(build.canvas.width, ATLAS_WIDTH);
    assert.equal(build.canvas.height, ATLAS_BASE_HEIGHT);
    assert.equal('buildUsedGlyphCodePoints' in build.metrics, false, 'base-only plan records no handoff');
    const before = build.ctx.calls.fillText.length;
    const plan = ensureNativeGlyphPages(build.metrics, {
      bundle: poisonedBundle('base-only'),
      instancesData: poisonedInstances('base-only'),
    });
    assert.equal(plan, baseOnlyPlan);
    assert.equal(build.ctx.calls.fillText.length, before, 'base-only plan bakes no extra native page');
    assert.equal(build.metrics.nativePagesState.pages.size, 0);
  });
  assert.equal(collectUsedGlyphCodePoints(bundle, instances).size, 11, 'fixture intact');
});

test('M432 O2: skipClearRect opt-in drops only clearRect and keeps bake output identical', () => {
  const { used, nativePlan } = fullSceneFixture();
  const dpr2 = withFakeDom(2, () => {
    const withClear = buildGlyphAtlas(used, { nativePlan });
    const skipped = buildGlyphAtlas(used, { nativePlan, skipClearRect: true });
    return { withClear, skipped };
  });
  assert.deepEqual(dpr2.withClear.ctx.calls.clearRect, [[0, 0, ATLAS_MAX_WIDTH, ATLAS_HEIGHT]], 'default keeps the clearRect');
  assert.deepEqual(dpr2.skipped.ctx.calls.clearRect, [], 'opt-in skips clearRect');
  assert.deepEqual(dpr2.skipped.ctx.calls.measureText, dpr2.withClear.ctx.calls.measureText, 'measureText identical');
  assert.deepEqual(dpr2.skipped.ctx.calls.fillText, dpr2.withClear.ctx.calls.fillText, 'fillText identical');
  assert.deepEqual(dpr2.skipped.metrics.advances, dpr2.withClear.metrics.advances, 'advances identical');
  assert.deepEqual(dpr2.skipped.metrics.bakedSlots, dpr2.withClear.metrics.bakedSlots, 'baked slots identical');
  assert.equal(dpr2.skipped.segments.glyphCount, dpr2.withClear.segments.glyphCount, 'segment glyphCount identical');
  assert.equal(dpr2.skipped.segments.glyphCount, used.size);
  assert.deepEqual(
    Object.keys(dpr2.skipped.segments).sort(),
    Object.keys(dpr2.withClear.segments).sort(),
    'segment field shape unchanged',
  );
  assert.equal(bakeDigest(dpr2.skipped), bakeDigest(dpr2.withClear), 'bake product hash identical with/without clearRect');

  const oddPlan = resolveNativeGlyphPlan({ fontSizes: [16, 18, 20, 22, 24], dpr: 1 });
  const dpr1 = withFakeDom(1, () => ({
    withClear: buildGlyphAtlas(used, { nativePlan: oddPlan }),
    skipped: buildGlyphAtlas(used, { nativePlan: oddPlan, skipClearRect: true }),
  }));
  assert.deepEqual(dpr1.withClear.ctx.calls.clearRect, [[0, 0, ATLAS_WIDTH, ATLAS_BASE_HEIGHT]]);
  assert.deepEqual(dpr1.skipped.ctx.calls.clearRect, []);
  assert.deepEqual(dpr1.skipped.ctx.calls.fillText, dpr1.withClear.ctx.calls.fillText);
  assert.deepEqual(dpr1.skipped.metrics.advances, dpr1.withClear.metrics.advances);
  // Non-boolean truthy option does not silently disable the clear.
  const strict = withFakeDom(1, () => buildGlyphAtlas(used, { nativePlan: oddPlan, skipClearRect: 1 }));
  assert.equal(strict.ctx.calls.clearRect.length, 1, 'skipClearRect requires literal true');
});

test('M432 O1 integration: prototype DPR2 mountIR consumes the handoff once and bakes 44 native fills', () => {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    CanvasRenderingContext2D: globalThis.CanvasRenderingContext2D,
    probe: globalThis.__mountIRMeasureTextProbe,
  };
  class FakeCtx {
    constructor() {
      this.font = '';
      this.fillStyle = '';
      this.textBaseline = '';
      this.textAlign = '';
      this.fills = 0;
      this.clears = 0;
    }
    measureText() { return { width: 10 }; }
    fillText() { this.fills += 1; }
    clearRect() { this.clears += 1; }
  }
  const ctx = new FakeCtx();
  const makeCanvas = () => ({
    width: 0,
    height: 0,
    style: {},
    getContext(kind) { return kind === '2d' ? ctx : null; },
  });
  globalThis.CanvasRenderingContext2D = FakeCtx;
  globalThis.window = globalThis;
  globalThis.window.devicePixelRatio = 2;
  globalThis.document = {
    createElement(tag) { return tag === 'canvas' ? makeCanvas() : {}; },
    getElementById() { return null; },
    body: { appendChild() {} },
  };
  delete globalThis.__mountIRMeasureTextProbe;
  try {
    const page = createMountIRPageApi({ kernelMode: 'prototype', headless: true, canvas: makeCanvas() });
    const instances = [
      ...buildDeckShellInstances(),
      ...buildDeckCardInstances({ count: 22 }),
      ...buildHudInstances({ handCount: 5 }),
    ];
    const res = page.mountIR(createFullSceneBundle(), instances);
    assert.equal(res.ok, true);
    const gm = page.drawPlan.glyphMetrics;
    assert.equal(Object.prototype.hasOwnProperty.call(gm, 'buildUsedGlyphCodePoints'), false, 'mount consumed the one-shot handoff');
    assert.equal(gm.nativePagesState.pages.size, 4);
    assert.equal(gm.nativePagesState.nativeFillTextCalls, 44, '4 pages x 11 used glyphs');
    assert.equal(ctx.fills, 11 + 44, '11 base fills + 44 native fills, no duplicate native bake');
    assert.equal(ctx.clears, 1, 'default path keeps the single atlas clearRect');
    assert.equal(page.glyphAtlasState.canvas.width, ATLAS_MAX_WIDTH);
    assert.equal(page.glyphAtlasState.canvas.height, ATLAS_HEIGHT);
  } finally {
    if (prev.window === undefined) delete globalThis.window;
    else globalThis.window = prev.window;
    if (prev.document === undefined) delete globalThis.document;
    else globalThis.document = prev.document;
    if (prev.CanvasRenderingContext2D === undefined) delete globalThis.CanvasRenderingContext2D;
    else globalThis.CanvasRenderingContext2D = prev.CanvasRenderingContext2D;
    if (prev.probe === undefined) delete globalThis.__mountIRMeasureTextProbe;
    else globalThis.__mountIRMeasureTextProbe = prev.probe;
  }
});
