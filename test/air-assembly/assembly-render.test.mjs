import test from 'node:test';
import assert from 'node:assert/strict';

import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createAir1RuntimeAssembly } from './helpers.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  decodeDrawInstances,
  decodeNewInstances,
  colorMatches,
  assertClose,
} from './helpers.mjs';

const WASM = readFontShaperWasm();

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.platformViewport || { width: 800, height: 600, dpr: 1 },
    publishDiagnostics: options.publishDiagnostics,
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: options.html === undefined ? '' : options.html,
    cssTexts: options.cssTexts,
    viewport: options.viewport,
    composite: options.composite,
    resourceMap: options.resourceMap,
    rasterizeGlyph: options.rasterizeGlyph,
  });
  return { gl, platform, handle };
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

test('assembly handle exposes the full runtime surface and default viewport', () => {
  const { handle, platform } = build({ html: '<div></div>' });
  try {
    assert.equal(handle.version, 'air-assembly/1');
    for (const key of [
      'doc', 'root', 'runtime', 'styleResolver', 'layoutEngine', 'fontEngine', 'shaper', 'atlas',
      'renderer', 'textureManager', 'platform', 'init', 'renderFrame', 'flushDirty', 'diagnostics',
      'getStats', 'getViewport', 'dispose',
    ]) {
      assert.ok(Object.prototype.hasOwnProperty.call(handle, key), `handle.${key} must exist`);
    }
    assert.equal(typeof handle.renderFrame, 'function');
    assert.equal(typeof handle.diagnostics, 'function');
    assert.equal(typeof handle.getStats, 'function');
    assert.equal(typeof handle.dispose, 'function');
    assert.equal(handle.doc.documentElement, handle.root);
    assert.equal(handle.doc.nodeType, 9);
    assert.equal(handle.root.tagName, 'HTML');
    assert.equal(handle.platform, platform);
    assert.deepEqual(handle.getViewport(), { width: 800, height: 600, dpr: 1 });
    assert.equal(handle.init.mounted, true);
    assert.equal(handle.getStats().mounted, true);
  } finally {
    closeHandle(handle);
  }
});

test('simple HTML inline-style box renders a frame with instances and draw calls > 0', () => {
  const { gl, handle } = build({
    html: '<div style="width:120px;height:40px;background:#ff0000"></div>',
  });
  try {
    const result = handle.renderFrame(16);
    assert.equal(result.rendered, true);
    assert.ok(result.instanceCount > 0, 'instanceCount > 0');
    assert.ok(result.drawCalls > 0, 'drawCalls > 0');
    assert.equal(result.instanceCount, 1);
    assert.equal(gl.state.draws.length, 1);
    assert.equal(gl.state.draws[0].type, 'drawArraysInstanced');
    assert.equal(gl.state.draws[0].instances, 1);
    const [instance] = decodeDrawInstances(gl);
    assert.equal(instance.params[0], RENDER_KIND.BOX);
    assertClose(assert, instance.posSize[0], 0);
    assertClose(assert, instance.posSize[1], 0);
    assertClose(assert, instance.posSize[2], 120);
    assertClose(assert, instance.posSize[3], 40);
    assert.ok(colorMatches(instance.color, [1, 0, 0, 1]), `expected red, got ${instance.color}`);
  } finally {
    closeHandle(handle);
  }
});

test('diagnostics snapshot validates against the contract and is published', () => {
  const { platform, handle } = build({
    html: '<div style="width:80px;height:30px;background:#00ff00"></div>',
  });
  try {
    handle.renderFrame(10);
    const snapshot = handle.diagnostics();
    const check = validateDiagnosticsSnapshot(snapshot);
    assert.deepEqual(check, { ok: true, errors: [] });
    assert.equal(snapshot.engine, 'air-native');
    assert.equal(snapshot.ready, true);
    assert.equal(snapshot.frameCount, 1);
    assert.equal(snapshot.layoutCount, 1);
    assert.ok(snapshot.drawnBoxes >= 1);
    assert.ok(snapshot.drawCalls >= 1);
    assert.ok(snapshot.lastFrame.instanceCount >= 1);
    assert.ok(snapshot.lastFrame.drawCalls >= 1);
    assert.equal(typeof snapshot.lastFrame.frameMs, 'number');
    assert.equal(snapshot.renderedRuns.length >= 1, true);
    for (const run of snapshot.renderedRuns) {
      assert.equal('occluded' in run, false);
    }
    assert.equal(platform.__state.published.length, 1);
    assert.deepEqual(validateDiagnosticsSnapshot(platform.__state.published[0]), { ok: true, errors: [] });
    assert.equal(platform.__state.published[0].frameCount, 1);
  } finally {
    closeHandle(handle);
  }
});

test('inline <style> text is auto-collected and applied to class selectors', () => {
  const { gl, handle } = build({
    html: '<style>.box { width: 60px; height: 30px; background: #00ff00; }</style><div class="box"></div>',
  });
  try {
    const result = handle.renderFrame(12);
    assert.equal(result.rendered, true);
    const css = handle.getStats().css;
    assert.equal(css.sourceCount, 0, 'precompiled path compiles no CSS text');
    assert.equal(css.ruleCount, 1);
    assert.equal(css.skippedRules, 0);
    const [instance] = decodeDrawInstances(gl);
    assertClose(assert, instance.posSize[2], 60);
    assertClose(assert, instance.posSize[3], 30);
    assert.ok(colorMatches(instance.color, [0, 1, 0, 1]), `expected green, got ${instance.color}`);
  } finally {
    closeHandle(handle);
  }
});

test('injected cssTexts cascade after inline <style>, source order breaks ties, specificity wins', () => {
  const { gl, handle } = build({
    html: '<style>.x { width: 40px; height: 20px; background: #ff0000; } .ord { width: 10px; height: 10px; background: #ff0000; }</style><div class="x" id="hero"></div><div class="ord"></div>',
    cssTexts: [
      '.x { background: #0000ff; }',
      '.ord { background: #0000ff; }',
      '#hero { background: #00ff00; }',
      'div { width: 100px; height: 20px; }',
    ],
  });
  try {
    handle.renderFrame(10);
    const instances = decodeDrawInstances(gl);
    assert.equal(instances.length, 2);
    const hero = instances[0];
    const ord = instances[1];
    assert.ok(colorMatches(hero.color, [0, 1, 0, 1]), `expected #hero green, got ${hero.color}`);
    assertClose(assert, hero.posSize[2], 40, 1e-4, 'class rule specificity beats later type rule');
    assert.ok(colorMatches(ord.color, [0, 0, 1, 1]), `expected .ord later source-order blue, got ${ord.color}`);
    assertClose(assert, ord.posSize[2], 10, 1e-4, 'class rule specificity beats later type rule');
    assert.equal(handle.getStats().css.sourceCount, 0, 'precompiled path compiles no CSS text');
    assert.equal(handle.getStats().css.ruleCount, 6, '2 inline style rules + 4 injected cssText rules baked');
  } finally {
    closeHandle(handle);
  }
});

test('inline style attribute overrides stylesheet declarations', () => {
  const { gl, handle } = build({
    html: '<div class="card" style="background: rgb(255, 255, 0); width: 50px; height: 25px"></div>',
    cssTexts: ['.card { width: 200px; height: 100px; background: #ff0000; }'],
  });
  try {
    handle.renderFrame(10);
    const [instance] = decodeDrawInstances(gl);
    assert.ok(colorMatches(instance.color, [1, 1, 0, 1]), `expected yellow inline, got ${instance.color}`);
    assertClose(assert, instance.posSize[2], 50);
    assertClose(assert, instance.posSize[3], 25);
  } finally {
    closeHandle(handle);
  }
});

test('attribute selectors and descendant class rules apply through the cascade', () => {
  const { gl, handle } = build({
    html: '<div class="panel" data-role="lead"><span class="tag"></span></div>',
    cssTexts: [
      '[data-role="lead"] { width: 90px; height: 30px; background: #ff8000; }',
      '.panel .tag { display: block; width: 20px; height: 20px; background: #0000ff; }',
    ],
  });
  try {
    handle.renderFrame(10);
    const instances = decodeDrawInstances(gl);
    assert.equal(instances.length, 2);
    const lead = instances.find((i) => colorMatches(i.color, [1, 0.501960813999176, 0, 1], 0.02));
    assert.ok(lead, 'attribute selector background rendered');
    assertClose(assert, lead.posSize[2], 90);
    assertClose(assert, lead.posSize[3], 30);
    const tag = instances.find((i) => colorMatches(i.color, [0, 0, 1, 1]));
    assert.ok(tag, 'descendant class selector background rendered');
    assertClose(assert, tag.posSize[2], 20);
  } finally {
    closeHandle(handle);
  }
});

test('linear-gradient background renders LINEAR_GRAD instances with drawCalls > 0', () => {
  const { gl, handle } = build({
    html: '<div style="width:100px;height:50px;background-image: linear-gradient(90deg, #ff0000, #0000ff)"></div>',
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.ok(result.instanceCount > 0);
    assert.ok(result.drawCalls > 0);
    const instances = decodeNewInstances(gl);
    const grad = instances.find((i) => i.params[0] === RENDER_KIND.LINEAR_GRAD);
    assert.ok(grad, 'gradient instance emitted');
    assertClose(assert, grad.posSize[2], 100);
    assertClose(assert, grad.posSize[3], 50);
    assert.ok(Number.isFinite(grad.params[1]) && grad.params[1] >= 0, 'gradient table texel base carried in params');
  } finally {
    closeHandle(handle);
  }
});

test('radial-gradient background renders RADIAL_GRAD instances', () => {
  const { gl, handle } = build({
    // Kernel radial grammar (see m709-conic-gradient-paint): bare
    // `radial-gradient(red, blue)` resolves to the RADIAL_GRAD kind; explicit
    // shape/position descriptors such as `circle at center` hit the kernel's
    // gradient-ref-without-table feature gate (feature 1) and fail the frame.
    html: '<div style="width:80px;height:80px;background-image: radial-gradient(#ff0000, #0000ff)"></div>',
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const grad = decodeNewInstances(gl).find((i) => i.params[0] === RENDER_KIND.RADIAL_GRAD);
    assert.ok(grad, 'radial gradient instance emitted');
    assertClose(assert, grad.posSize[2], 80);
    assertClose(assert, grad.posSize[3], 80);
    assert.ok(grad.extra[0] > 0 && grad.extra[1] > 0, 'radial radii carried in extra');
  } finally {
    closeHandle(handle);
  }
});

test('radial-gradient with explicit shape descriptor renders through the kernel gate', () => {
  const circle = build({
    html: '<div style="width:80px;height:40px;background-image: radial-gradient(circle at center, #ff0000, #0000ff)"></div>',
  });
  const ellipse = build({
    html: '<div style="width:80px;height:40px;background-image: radial-gradient(ellipse at center, #ff0000, #0000ff)"></div>',
  });
  try {
    const circleResult = circle.handle.renderFrame(10);
    assert.equal(circleResult.rendered, true, circleResult.error || 'explicit circle shape must render');
    const circleGrad = decodeNewInstances(circle.gl).find((i) => i.params[0] === RENDER_KIND.RADIAL_GRAD);
    assert.ok(circleGrad, 'explicit circle radial gradient instance emitted');
    assertClose(assert, circleGrad.posSize[2], 80);
    assertClose(assert, circleGrad.posSize[3], 40);
    // circle farthest-corner on an 80x40 box: r = hypot(40, 20), both axes equal.
    assertClose(assert, circleGrad.extra[0], Math.hypot(40, 20), 1e-3, 'circle rx');
    assertClose(assert, circleGrad.extra[1], Math.hypot(40, 20), 1e-3, 'circle ry');
    assertClose(assert, circleGrad.extra[0], circleGrad.extra[1], 1e-4, 'circle radii are equal');
    assertClose(assert, circleGrad.extra[2], 0, 1e-4, 'circle center x');
    assertClose(assert, circleGrad.extra[3], 0, 1e-4, 'circle center y');

    const ellipseResult = ellipse.handle.renderFrame(10);
    assert.equal(ellipseResult.rendered, true, ellipseResult.error || 'explicit ellipse shape must render');
    const ellipseGrad = decodeNewInstances(ellipse.gl).find((i) => i.params[0] === RENDER_KIND.RADIAL_GRAD);
    assert.ok(ellipseGrad, 'explicit ellipse radial gradient instance emitted');
    assertClose(assert, ellipseGrad.posSize[2], 80);
    assertClose(assert, ellipseGrad.posSize[3], 40);
    // ellipse farthest-corner on an 80x40 box: base 40x20 scaled by hypot(1, 1).
    assertClose(assert, ellipseGrad.extra[0], 40 * Math.SQRT2, 1e-3, 'ellipse rx');
    assertClose(assert, ellipseGrad.extra[1], 20 * Math.SQRT2, 1e-3, 'ellipse ry');
    assert.ok(ellipseGrad.extra[0] > ellipseGrad.extra[1], 'ellipse radii stay anisotropic');
    assertClose(assert, ellipseGrad.extra[2], 0, 1e-4, 'ellipse center x');
    assertClose(assert, ellipseGrad.extra[3], 0, 1e-4, 'ellipse center y');
  } finally {
    closeHandle(circle.handle);
    closeHandle(ellipse.handle);
  }
});

test('@media rule applies only when viewport matches width threshold', () => {
  const html = '<style>@media (min-width: 700px) { .m { width: 50px; height: 20px; background: #00ff00; } }</style><div class="m"></div>';
  const wide = build({ html, platformViewport: { width: 800, height: 600, dpr: 1 } });
  const narrow = build({ html, platformViewport: { width: 500, height: 400, dpr: 1 } });
  try {
    const wideRes = wide.handle.renderFrame(10);
    const narrowRes = narrow.handle.renderFrame(10);
    assert.equal(wideRes.instanceCount, 1);
    assert.equal(narrowRes.instanceCount, 0);
    assert.equal(wideRes.drawCalls, 1);
    assert.equal(narrowRes.drawCalls, 0);
    const wideInstances = decodeNewInstances(wide.gl);
    assert.ok(colorMatches(wideInstances[0].color, [0, 1, 0, 1]));
  } finally {
    closeHandle(wide.handle);
    closeHandle(narrow.handle);
  }
});

test('inline SVG element renders a box from class and inline styles', () => {
  const { gl, handle } = build({
    html: '<svg class="icon" style="width:24px;height:24px"></svg>',
    cssTexts: ['.icon { background: #123456; }'],
  });
  try {
    handle.renderFrame(10);
    const [instance] = decodeDrawInstances(gl);
    assert.equal(instance.params[0], RENDER_KIND.BOX);
    assertClose(assert, instance.posSize[2], 24);
    assertClose(assert, instance.posSize[3], 24);
    assert.ok(Math.abs(instance.color[0] - 0x12 / 255) < 0.01, 'svg class background red channel');
    assert.ok(Math.abs(instance.color[1] - 0x34 / 255) < 0.01, 'svg class background green channel');
    assert.ok(Math.abs(instance.color[2] - 0x56 / 255) < 0.01, 'svg class background blue channel');
  } finally {
    closeHandle(handle);
  }
});

test('empty HTML renders without crashing with zero instances and valid diagnostics', () => {
  const { gl, handle } = build({ html: '' });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.instanceCount, 0);
    assert.equal(result.drawCalls, 0);
    assert.equal(gl.state.draws.length, 0);
    const snapshot = handle.diagnostics();
    assert.deepEqual(validateDiagnosticsSnapshot(snapshot), { ok: true, errors: [] });
    assert.equal(snapshot.ready, true);
    assert.equal(snapshot.frameCount, 1);
    assert.equal(snapshot.lastFrame.instanceCount, 0);
  } finally {
    closeHandle(handle);
  }
});

test('malformed HTML without closing tags is tolerated and still renders', () => {
  const { handle } = build({ html: '<div><span style="background:#ff0000">hi' });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.ok(typeof result.instanceCount === 'number');
    assert.deepEqual(validateDiagnosticsSnapshot(handle.diagnostics()), { ok: true, errors: [] });
  } finally {
    closeHandle(handle);
  }
});

test('display:none subtrees are excluded from emitted instances', () => {
  const { gl, handle } = build({
    html: '<div style="width:30px;height:20px;background:#ff0000"></div><div style="display:none;width:30px;height:20px;background:#00ff00"></div>',
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.instanceCount, 1);
    const instances = decodeDrawInstances(gl);
    assert.equal(instances.length, 1);
    assert.ok(colorMatches(instances[0].color, [1, 0, 0, 1]));
  } finally {
    closeHandle(handle);
  }
});

test('viewport option pins layout width for percentage-sized elements', () => {
  const { gl, handle } = build({
    html: '<div style="width:100%;height:10px;background:#ff0000"></div>',
    viewport: { width: 320, height: 240, dpr: 2 },
  });
  try {
    assert.deepEqual(handle.getViewport(), { width: 320, height: 240, dpr: 2 });
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const [instance] = decodeDrawInstances(gl);
    assertClose(assert, instance.posSize[2], 320);
    assertClose(assert, instance.posSize[3], 10);
  } finally {
    closeHandle(handle);
  }
});

test('determinism: two assemblies produce identical decoded instance frames and counts', () => {
  const html = '<style>.a { width: 50px; height: 20px; background: #ff0000; }</style><div class="a"></div><div style="width:20px;height:20px;background:#0000ff"></div>';
  const cssTexts = ['.a { height: 30px; }'];
  const first = build({ html, cssTexts });
  const second = build({ html, cssTexts });
  try {
    const r1 = first.handle.renderFrame(100);
    const r2 = second.handle.renderFrame(100);
    assert.equal(r1.rendered, true);
    assert.equal(r2.rendered, true);
    assert.equal(r1.instanceCount, r2.instanceCount);
    assert.equal(r1.drawCalls, r2.drawCalls);
    const a = decodeDrawInstances(first.gl).map((i) => ({ ...i }));
    const b = decodeDrawInstances(second.gl).map((i) => ({ ...i }));
    assert.deepEqual(a, b);
  } finally {
    closeHandle(first.handle);
    closeHandle(second.handle);
  }
});

test('invalid selector rule is skipped while valid rules still apply', () => {
  const { gl, handle } = build({
    html: '<style>.bad..selector { background: #ff0000; } .good { width: 40px; height: 20px; background: #00ff00; }</style><div class="good"></div>',
  });
  try {
    handle.renderFrame(10);
    const css = handle.getStats().css;
    assert.equal(css.ruleCount, 1);
    assert.equal(css.skippedRules, 0);
    assert.equal(css.skippedSelectors.length, 0);
    assert.ok(css.precompiledDiagnosticsCount >= 1, 'baked diagnostics record the skipped selector');
    const [instance] = decodeDrawInstances(gl);
    assert.ok(colorMatches(instance.color, [0, 1, 0, 1]));
  } finally {
    closeHandle(handle);
  }
});
